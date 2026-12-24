# LOVM addendum 6: the reader's signals on real texts

Adds to [lovm.md](lovm.md) and changes what it and addenda [1](lovm-addendum-1.md) and [2](lovm-addendum-2.md) say of the signals that need only the reader. Sixteen of them are gone, a draft's first word no longer counts, and the predictability tint has a fixed cut-off.

## 1. What was tried

The 20 signals that need nothing but a reader were run on six real texts: a letter, two thesis excerpts, a news article, an opinion piece and a column, 149 sentences and 69 paragraphs. The reader was `Qwen3.5-2B-Base` at 4 bits on MLX, and each signal had the cut-off validation gives it, from the twelve bundled essays. The marks were judged by hand by one reader, who also wrote the theses. It is a rough check.

| Signal | Grade on the reference sets | On the real texts |
|---|---|---|
| `thesis.jump` | AUC 0.96 | 5 marks, all on the paragraph that states the thesis. **Kept** |
| `paragraph_break.missing` | AUC 0.93 | 1 mark, a good one. **Kept** |
| `predictability.spike` | AUC 0.91 | 4 marks, all on a text's opening words. **Kept**, see 2 |
| `predictability.run` | AUC 0.95 | Marks nothing, tints. **Kept**, see 3 |
| `redundancy.probability` | First in 35 of 35 | 26 of 57 paragraphs, mostly wrong |
| `stance.connective` | AUC 0.81 | 23 of 69 paragraphs, mostly wrong |
| `audience` | AUC 0.97 | Every paragraph of the news article is for experts |
| `promise.opened`, `promise.dangling` | AUC 0.95 | No marks; missed "Let's take two examples" |
| `relation.missing_link` | AUC 0.83 | 2 marks, both right, but its grade never lets it make one on its own |
| `relation.wrong_link`, `context_gain` | AUC 0.86; first in 25% | Can make no mark on their own either; nothing seen to change that for |
| `predictability.confident_miss` | AUC 0.68 | 9 marks once the first word was left out, at most 2 of them right |
| `promise.delivered`, `reference.continuation`, `paragraph_break.unexpected`, `thesis.likelihood`, `thesis.drop.sentences`, `unused.removal`, `dependency.removal` | Uninformative | Not used |

As with the tones in [addendum 5](lovm-addendum-5.md), a high grade on texts written or planted for the purpose was no sign of use.

`thesis.drop.rivals`, which also needs a generator, was not part of this and stays. So do the embedder's own signals.

## 2. The first word

Nothing comes before a draft's first token, so it is always very unexpected. It took nine of the ten highest spikes of the bundled essays, which also pushed the cut-off up for every other word. It is now left out wherever the draft is read word by word. Over the 36 texts with two swapped words, those over the cut-off go from 6 to 13; on the real texts two marks are left, one of them a real slip ("change the own oil").

## 3. The tint

A sentence was tinted by its rank within the draft, so every draft was tinted, half of it strongly, however original it was. Now only sentences whose words the reader gave a chance of 20% or more, on average, are tinted, by that chance. That is 6 of the 149 sentences: textbook definitions, stock phrasing and a sentence said twice. A draft with none has no tint, and the button says so.

The cut-off is the same for every reader. A larger one foresees more and will tint more.

## 4. What went with them

- **Marks**: Sets up, Pays off, Dangling, Unprepared, Against thesis, Early break, Wrong link, Missing link and Great. Off-thesis is now only for endings; drift and a rough transition together are a Tangent. Dismissals of the marks that are gone are dropped, and a saved version that has one shows none in its place.
- **What the reader holds**: open promises, unclear references, the audience the text reads as written for, how well the thesis could be stated, and the takeaway, see 5. Nothing is left of it, so the panel for it at the caret went too.
- **The line**: its Preparation and Stance profiles, and the share the thesis and unclear references had in it.
- **The reader**: the entropy of each prediction, which only `predictability.confident_miss` read.
- **Reference sets**: references, audiences, relations and stance, the enumerations of the essays, and the truncated enumeration and split paragraph planters.

A measurement with a reader and an embedder, and no generator, now takes 192 texts instead of 716. The signals have to be measured again.

## 5. The takeaway

The one-line takeaway, of the whole draft and after each paragraph, was what the reader wrote on with after "In one sentence, the point of this piece is that". A base model of 2B parameters does not sum up: for the letter it wrote "I'm not paranoid. I'm not a paranoid, I'm a rationalist. I'm not", and for the second thesis excerpt that agentic AI "is not a conventional statistical test". It is gone, and with it `thesis.drop.summary`, which compared these lines with the thesis and never found the planted paragraph.
