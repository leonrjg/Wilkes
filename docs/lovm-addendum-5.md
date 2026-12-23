# LOVM addendum 5: hidden states removed

Adds to [lovm.md](lovm.md) and changes what it and addenda [1](lovm-addendum-1.md) and [2](lovm-addendum-2.md) say of hidden states. LOVM now uses only what a reader puts out: how expected each token is, how likely each continuation is, and which answer it gives.

## 1. What is gone, and what it had shown

Grades are those of `Qwen3.5-2B-Base` at 4 bits on MLX. "Real texts" are a letter, two thesis excerpts, a news article, an opinion piece and a column, 115 sentences.

| Removed | What it had shown |
|---|---|
| Doubt, a probe for claims about names, numbers and anything else | Uninformative on all three: AUC 0.67, 0.59 and 0.70 |
| Hedging, a direction | AUC 0.94 on held-out pairs. On real texts it marked 9 sentences and nearly all of them wrongly, such as "I am still not that trusting." |
| Warmth, a direction | AUC 1.00 on held-out pairs. On real texts it marked 2, both wrongly |
| Concreteness, a direction | AUC 1.00 on held-out pairs. On real texts it marked none |
| Formality, a direction | AUC 1.00 on held-out pairs. On real texts it told the formal ones from the others. It was of use only where the brief asked for a tone, and was not worth all of this for that alone |
| The same tones by dictionary features | Never graded |
| Reference, unused paragraph and dependency by attention; dependency by input attribution | Never graded. MLX provides neither |

Pairs written to differ in one tone are far easier to tell apart than the sentences of a draft, so a high grade on them was no sign of use.

With them went what existed only for them:

- the reader operations for hidden states, attention and input attribution, the fitting of readouts, the dictionaries and their downloads, and the contrast, control and true-or-false sets;
- the tone field of the brief, and the "Hedged" and "Off tone" marks;
- "Hanging claim", which needed doubt, and `coverage.claim`, which nothing else used;
- "Brilliant", which took two independent ways of telling that a piece rests on a paragraph, where one is left;
- the tints by tone and by what a sentence rests on.

## 2. What was kept with a document

A tone in a saved brief is left out when it is next saved. Dismissals of the marks that are gone are dropped, and a saved version that has one shows none in its place.

The configuration that tiers are stored under no longer names a dictionary, so the signals have to be measured again.

## 3. Also uninformative

These read the output, not the inside, and were left as they were until [addendum 6](lovm-addendum-6.md): `dependency.removal`, `unused.removal`, `thesis.drop.sentences`, `thesis.likelihood`, `reference.continuation`, `promise.delivered`, `paragraph_break.unexpected` and `predictability.confident_miss`. All were uninformative when measured again on the same reader after this change. A signal with that grade marks nothing.
