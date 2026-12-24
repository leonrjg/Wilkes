# LOVM addendum 3: the reasoning checker

Adds to [lovm.md](lovm.md) and addenda [1](lovm-addendum-1.md) and [2](lovm-addendum-2.md). It describes the second reader slot as built.

## 1. What it is

A process reward model is a language model trained to say of each step of an argument whether it holds. LOVM gives it the sentences of a draft as steps. One model is chosen, and it does both things: it marks the sentences it doubts, and it says why when asked.

| Model | How it judges | Time | Runs on |
|---|---|---|---|
| `ryokamoi/Qwen-2.5-7B-FoVer-PRM-2026` (Apache-2.0) | In one word after each sentence, given those before it: the odds between its two answer words are the score | A draft in seconds | Transformers, MLX |
| `skylenage-ai/GPRM-4B` (MIT) | By writing a review of each sentence, given those around it, and a verdict after that | 10 to 15 seconds a sentence | MLX |

## 2. Components

- **Operation**: `judgements`, in the reading worker. For texts, places in them and a set of answers, it returns the log of each answer's chance at each place. The checker uses it with two, and takes the odds between them. A text is read once, and read on from where it differs from one read before. A cancel is heard between passes of 256 tokens.
- **Catalogue entry** (`VERIFIERS` in `crates/core/src/read/engines/python.rs`): the format, which is one of the two kinds above (`CheckFormat` in `crates/core/src/read/verify.rs`), and the bits the weights are taken down to on loading, where they are published at full precision only.
- **Slot**: `lovm.verifier`, an engine and a model. It loads beside the reader in the same worker, so it has to be on the reader's engine. It loads only while drafts are read, and runs on another Wilkes when reading does.
- **Signal**: `step.unsound`, at the idle cadence. It raises `unsound`, shown as the "Doesn't hold" mark.

A model of either kind needs a catalogue entry and no code, as long as its answer is one of two words or marks. One that scores with a layer of its own instead of words needs loading code that does not exist.

## 3. Trust

The signal is not graded by the measurement of the others. Its cut-off is in the catalogue, its tier is always tentative, and attaching or removing the checker does not invalidate what was measured of the reader.

GPRM is taken at its own verdict. For FoVer the cut-off is a chance of 0.2. It was set on six texts (115 sentences) after seeing the results on them, so expect it to do worse elsewhere:

| | Doubted | Defensible, in the reading of whoever set it |
|---|---|---|
| Cut-off 0.5 | 17 | Fewer than half |
| Cut-off 0.2 | 6 | 4 or 5 |
| Cut-off 0.2 in the app, on the texts as Wilkes splits them | 8 | 4 or 5 |

It passed three known errors in the same texts: a definition of the p-value, one of the average treatment effect, and an "accepted" null hypothesis.

At 4 bits it lost a sound doubt and gained two unsound ones; at 8 bits it agreed with full precision.

## 4. Known faults of FoVer

- It doubts fragments, and sometimes what follows them. "Dear Scott," is a sentence to the splitter, and "He et al." is cut off from the rest of its sentence. These are not patched with rules about wording.
- It defends what it doubts: asked why, it never takes a doubt back.

## 5. Why a sentence does not hold

With a decision model and an indexed library, what the checker says is also looked for in the library without being asked, see [addendum 4](lovm-addendum-4.md), section 5.

"Why" on a "Doesn't hold" mark is answered by the model that made it, with no language model needed. There was a third slot for this, `lovm.explainer`, which is gone; a setting left from it is ignored. An answer is kept until the text around the sentence changes.

**FoVer** is asked after its own verdict: "What is the mistake in this step? Answer in one short sentence, in the language of the step." It was not trained to answer that, and still writes as the chat model it was made from. Without the last part it answered once in Chinese. On 11 sentences it doubted, 7 of them with a planted error, its reason was right for 7 of the 8 factual errors when first asked, in the wording without the language, and vague or wrong for the other 3. In the app an answer takes 2 to 9 seconds. A weak one is a sign of a false alarm: of "He et al." it says that it "does not form a complete sentence".

**GPRM** has written its reason by the time it marks a sentence, so it is shown at once. It is given up to 6,000 characters of the draft around the sentence, first compares the sentence with what comes before and after it, and then says what it makes of the sentence itself. Only the last is shown. Asked for that alone, it passed an error it otherwise finds, and its verdict means nothing before it has written.

Its authors describe the prompt format and have not published the wording, so the wording here is a reconstruction. "Step 5" in an answer is the fifth sentence of the draft.

Since GPRM also reads what follows, an edit has every sentence near it reviewed again. Typing withdraws the review under way. One that is done is kept for as long as nothing near its sentence changes.

GPRM was measured on an M4 with 24 GB, in the worker, on 14 sentences known to be wrong (13 written into six texts, and one a writer had made), the 4 others FoVer marked, and 10 it did not. It has not been run over a whole draft in the app.

| | Wrong ones found | Marked ones doubted too | Unmarked ones doubted |
|---|---|---|---|
| 4 bits, all parts | 8 | 1 | 2 |
| 4 bits, without the comparison with what follows | 7 | 1 | 1 |
| 8 bits, all parts | 6 | 0 | 0 |

These differences are small for so few sentences. 4 bits was taken for its speed. It passes the same errors FoVer does: the p-value, the average treatment effect and the accepted null.
