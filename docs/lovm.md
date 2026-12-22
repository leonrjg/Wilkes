# LOVM: look-over-my-shoulder editor assistance

LOVM reads a draft the way a first-time reader would and reports what happened to that reader: where they were surprised, what they are still waiting for, what they did not know, where they lost the thread. It shows this in the editor as a verdict on each sentence, remarks in the margin, and one line across the piece.

It is built from model-agnostic components. A model is described by what it can provide; a signal states what it needs; whatever a given model supports is measured on that model and shown accordingly.

Later measurements and the changes they bring are in [addendum 1](lovm-addendum-1.md) and [addendum 2](lovm-addendum-2.md). [Addendum 3](lovm-addendum-3.md) adds the reasoning checker and [addendum 4](lovm-addendum-4.md) the decisions, which replace the claim check and the search for missed outline points.

## 1. How it fits together

```
signals  ->  events  ->  verdicts and reader state  ->  editor surfaces
```

- **Signal**: one measurement from one source, over tokens, sentences, paragraphs or the whole document.
- **Event**: something that happened at a span ("a promise opened", "this word was unexpected"), with the signals that support it.
- **Verdict**: the badge a sentence gets, derived from its events.
- **Reader state**: what the reader holds at a position: inferred thesis, open promises, unresolved references, assumed audience.

Signal sources are the model roles: the existing `Embedder` and `Generator`, a second embedder slot for style (3.11), and a new `Reader` (3.1).

## 2. Inputs from the writer

- **Brief**: thesis in a sentence, intended audience, target tone; optionally an outline and source notes. Stored with the document. Signals that compare against it list the field they need.
- **Writer baseline**: the writer's earlier documents, used to express a score relative to their usual writing and as host texts for validation (3.6).

## 3. Components

### 3.1 Reader (new model role)

A sibling of `Embedder` and `Generator`: a language model asked to read text, not write it. It runs in a worker like the other roles and has its own engine dispatch, catalogue entries and settings.

Operations, each optional per engine and model:

| Operation | Returns |
|---|---|
| Token log-probabilities | For each token of a text: its log-probability, character offsets, and the top alternatives at that position |
| Continuation scoring | The log-probability of each candidate continuation after a shared context |
| Hidden states | Vectors at requested layers for requested token spans, pooled or per token |
| Attention | Weight from one span to others, for the layers that expose it |
| Input attribution | Gradient-based contribution of each input token to a continuation's probability |
| Prefix reuse | Extends an already-read prefix without re-reading it |

- **What is read and what is predicted are apart.** Only the positions that predict a token asked for go through the output head, which over a large vocabulary costs as much as the rest of the model; the tokens before them are read in the same pass. The likeliest alternatives of a token are found among the slices of the vocabulary whose highest are highest, not by a partition of all of it.
- **Checkpoints** are points in a text that reading can go on from, and belong to the reader rather than to a text. They form a tree: texts that start alike share theirs up to where they part, so a draft with a paragraph taken out, or a question put behind it, is read from there on. One is left at each blank line, which is where such texts part. Each holds only what its tokens added to the states that grow with the text, beside a copy of those that do not. Together they take an eighth of the free memory at most, and no more than 2 GB; past that the one longest unused goes.
- **Recorded texts** are named by the caller: how expected each token of a draft was is kept under its name, and asked of the model only where the draft has changed.
- **What is asked together is read together.** Candidates after one context are scored from one reading of it, and short contexts that open alike read what they share once and go on side by side. Every readout of a sentence comes from one pass, which ends at the deepest layer any of them needs. The continuations of several texts are written side by side on MLX; a batch makes nothing else there faster, since the time goes by the token.
- **`ReaderCapability`**: what a model on an engine provides, known without loading it, in the manner of `EmbedderCapability`: which operations, how many layers, which layers expose attention, context length, size.
- **Reader identity**: engine, model, artifact revision, precision or quantisation, tokenizer. Everything fitted or measured against a reader (readouts, feature bindings, tiers) is stored under this identity, as embedding indexes are under `EmbeddingSpaceIdentity`.
- **Worker kind**: the Reader is its own worker kind with its own residency permit, beside embed, generate and recognize.
- **First engine**: the Python worker. Transformers returns every operation above from one forward pass for an arbitrary Hugging Face model, and a model that needs a different Transformers release gets its own environment through the existing per-model environments. Candle and Ollama can later report the subset they expose (token log-probabilities and continuation scoring from the decoder's logits).
- **Where it runs**: this machine's worker, or another Wilkes over its HTTP API. What can be read with, the memory a model is put beside and the dictionaries that are installed are those of the machine that reads. The text of each read crosses and its answer comes back; readouts, bindings, fits and tiers are kept here under the reader identity, and a host whose reader no longer has that identity refuses the read.

### 3.2 Feature dictionaries (sparse autoencoders)

First-party support for dictionaries that decompose a reader's hidden states into sparse features.

- **Catalogue entry**: the reader it was trained on, repository, layers covered, width, sparsity, hook point, tensor layout.
- **Encode**: hidden states at a layer in, sparse feature activations out. It runs beside the reader, so only the requested features for the requested spans leave the worker.
- **Fit check**: the share of hidden-state variance a dictionary reconstructs on the installed reader, measured at install. This covers a reader that differs from the one the dictionary was trained on, such as a quantised or fine-tuned variant.
- **Feature finder**: dictionaries ship without labels, so a named concept (hedging, warmth) is bound to features by running a contrast set (3.4) and keeping the features that separate it on held-out items. Bindings are stored per reader identity and dictionary, with their held-out score.

### 3.3 Readouts

Linear readouts over hidden states, for concepts that do not need a dictionary.

- **Direction**: the difference of class means over a contrast set.
- **Probe**: a logistic classifier over a labelled set.
- Both are fitted per reader identity from the reference sets, with the layer chosen by cross-validation, and stored with their held-out score. Applying one returns a number per span and runs beside the reader.

### 3.4 Reference sets

Versioned data shipped with Wilkes, used to fit readouts, find features and validate signals.

- **Contrast pairs**: hedged and direct, abstract and concrete, and further tone axes.
- **Labelled sets**: true and false statements, beginner and expert explanations.
- **Control sets**: items that separate a concept from its confounds, such as long direct sentences and sentences that mention hedge words without hedging.
- **Planters**: procedures that plant one known flaw in a host text and record where: an unrelated paragraph, a same-subject tangent, a paraphrase of an earlier paragraph, a restating sentence, a swapped word pair, a hedged sentence, a register rewrite, a truncated enumeration, a conclusion that argues the opposite. Planters that rewrite text use the `Generator`. Host texts are bundled essays and the writer baseline.

### 3.5 Signal registry

The one place a signal is defined. An entry holds:

- its id and the claim it makes;
- its unit (token, sentence, paragraph, pair of spans, document);
- what it needs: an embedder role, reader operations, named readouts or feature bindings, brief fields;
- its cadence (3.7);
- the computation, from a document view and those dependencies to scored units;
- the planters that test it.

A signal is available on a configuration when everything it needs is present. Two signals can make the same claim by different means (reference ambiguity by continuation scoring, and by attention); they are separate entries that support the same event.

### 3.6 Validation and tiers

For a configuration (embedder, style embedder, reader, dictionary), each available signal is run over planted texts and scored on how well it ranks the planted unit within its document. The score sets the signal's tier on that configuration:

- **Established**: raises an event on its own.
- **Tentative**: raises an event marked tentative.
- **Corroborating**: adds to or subtracts from the strength of an event raised by another signal.

| Tier | Planted unit ranked first | AUC, for signals that score many units |
|---|---|---|
| Established | at least 90% | at least 0.95 |
| Tentative | at least 60% | at least 0.80 |
| Corroborating | above chance | at least 0.65 |
| Uninformative (listed, not used) | below that | below that |

- The band is read from the lower bound of the score's confidence interval, over at least 24 planted documents or labelled items per signal. The tones have the fewest, 24 held-out sentences each; they are also put to their control sets of 40 to 80.
- Each planter makes three documents of an essay, 36 over the bundled twelve. Established takes 35 or more, all of them right.
- A signal graded by how often it ranks the planted unit first is given up on, at the end of an essay, once for one of its flaws it has been tried on at least 12 documents and was right on one in twelve of them at most. Each flaw is counted on its own, since the grade is the worst flaw's: a signal that finds unrelated paragraphs but not tangents is uninformative whatever its count over both. It is listed as uninformative, with the score it had. One that is right two times in five on a flaw is given up on once in fifty; three times in ten, once in eleven; one time in five, three times in ten.
- A signal that has a control set takes the lower of its planted-flaw score and its control score.
- A run takes one text at a time and puts every signal to it, the texts made of one essay together, so that the reader goes on from what it has read. Scores are kept on disk as they come; a run that was stopped goes on from them, and they are dropped once the tiers are stored.

A signal fires above the score that all but one in fifty units of the host essays stay under, or above its floor when that is higher.

Tiers are stored per configuration identity and recomputed when the configuration or the reference-set version changes. Settings lists every signal with its availability, score and tier, so the effect of changing models is visible.

### 3.7 Analysis session

One per open document. It owns:

- **Segmentation**: paragraphs, sentences and tokens with ids that survive edits elsewhere in the document.
- **Caches**: signal results keyed by unit content, the context they depended on, and configuration identity.
- **Scheduling** in three cadences:
  - *keystroke*: extend the reader's prefix; token log-probabilities and the expected continuation;
  - *pause*: embedding, readout and feature signals for changed units and the units that depend on them;
  - *idle or on request*: per-paragraph removal tests, attribution, explanations.
- **Cancellation**: an edit cancels work it has made stale.
- **Normalisation**: each score is expressed as a rank within the document and relative to the writer baseline.
- **Windows** for documents longer than the reader can hold. The window size comes from memory per token, measured for the installed reader at install.
  - *Local signals* (predictability, promises, reference, tone) read overlapping windows aligned to paragraph boundaries, each prefixed with the brief's thesis and the opening paragraph.
  - *Document-level signals* (dependency, thesis likelihood) read a packed window: the opening, the conclusion and the candidate paragraphs. Dependency is measured per section first, then per paragraph inside the sections that carry weight.
  - Hidden states and attention are requested for the spans and layers a signal needs.

It emits events as they are established, revised or withdrawn.

### 3.8 Events, verdicts and reader state

- **Events** are typed and anchored to span ids. Each carries its supporting signals with their tiers, a strength, and whether it is provisional (later text can still resolve it). Agreement between independent sources raises strength.
- **Verdicts** map a sentence's events to one badge (section 5); the remaining events are available in its explanation.
- **Reader state** is computed at paragraph ends, and at any position on request. The line across the piece is a weighted combination of its components, with the weights defined in one place.

### 3.9 Explanations

`Generator` tasks, alongside the existing ones:

- **Explain an event**: span, event type and evidence in; one or two sentences out.
- **Margin remark**: the reader's reaction in their own words.
- **Stance check**: whether a conclusion agrees with the thesis.

### 3.10 Editor surfaces

In the text:

- a badge after each sentence, filled for established events and outlined for tentative ones;
- an underline on the very words a badge is about, where its event is about words (a surprisal spike, an ambiguous reference);
- margin remarks beside the sentences that caused them;
- lenses that tint the text by one signal (predictability, a tone feature, what a chosen sentence depends on);
- the expected continuation at the caret.

Above the text, one row: the number of marks and the way to the next and the previous, the line across the piece with a point at each mark, linked to the text both ways, what is drawn in the text (View), and the panel (Review). When the signals have not been measured on the models in use, or none of them is reliable on these, the row says so in place of the line: a draft without marks must not pass for a good one when the reader could not have made any. A pause or idle pass is announced as it starts, so that what a quick pass found is not taken for all there is.

In the panel:

- **Marks**: every mark in the order of the text, by kind if wanted, each led by what happened to the reader and at which words. The one at the caret is open where it stands in the list: its sentence, why (in words, with the evidence and how many sources agree), a rewrite to accept or not, which is then graded again, and dismissing it with a reason, kept with the document. Below them are the dismissed ones, the checks that failed, and what the reader holds at the caret.
- **Brief**: the brief editor, which keeps what is typed and says what each field is used for. Thesis and source notes are read by signals; the audience is shown beside the one the text reads as written for; the outline and the terms to explain are put to the decision model, see [addendum 4](lovm-addendum-4.md).
- **Versions**: badges that appeared, cleared or changed between a saved version and the text as it is.

In the settings: the two steps that make it work, choosing a reader and measuring the signals on it, then the models that add to it, then the signals by tier.

### 3.11 Style embedder

A second embedder slot: a separately selected embedding model with its own identity and setting, used by LOVM for voice and kept out of the semantic index. The embed worker keeps it loaded beside the main embedder, as the recognize worker keeps its several models. It runs where the main embedder runs, so on another Wilkes when embeddings do.

## 4. Signal catalogue

First-pass results are from `Qwen3.5-2B-Base` and three embedding models on small hand-written texts with planted flaws; they indicate whether a signal can work, and the validation in 3.6 replaces them.

| Signal | Claim | Needs | First pass |
|---|---|---|---|
| Predictability | This run is what anyone would write; this token is a stumble | Token log-probabilities | Clichés lower in 17 of 17 pairs; word-order errors raised surprisal in 98% |
| Open promise | An enumerated promise is open or delivered | Continuation scoring | 0.85 while open, 0.01 once delivered |
| Reference (readout) | A pronoun has more than one plausible antecedent | Continuation scoring | AUC 0.89 |
| Reference (attention) | Same | Attention | AUC 0.79, biased to the nearer noun |
| Tone | Hedging, concreteness and further axes | Feature binding; or hidden states, direction | Planted hedge ranked first in 3 of 3; features ignore mere mentions |
| Audience | Who the text reads as written for | Continuation scoring | 12 of 12 on very distinct texts |
| Unused paragraph | Nothing later rests on this | Attention; or continuation scoring per removal | Attention 6 of 6; removal 3 of 6 first, the rest second |
| Dependency ordering | What the conclusion rests on most | Attention, removal, input attribution | Methods disagree |
| Doubt | The reader doubts this claim | Hidden states, probe | 98% on city facts; 61–67% on general claims |
| Thesis likelihood | How well the reader could state the thesis here | Continuation scoring, brief | Jumps when the thesis is stated; weak on tangents |
| Flow | A rough transition between paragraphs | Embedder | 9 of 9 on unrelated and on tangent paragraphs |
| Thesis drift | A paragraph far from the thesis | Embedder, brief | 9 of 9 and 9 of 9 |
| Redundancy | A paragraph repeats a distant one | Embedder; token log-probabilities to corroborate | Top pair in 9 of 9 |
| Filler | A sentence restates the one before | Embedder; token log-probabilities to corroborate | AUC 0.89–0.98 |
| Coverage | A note is unused; a claim has nothing nearby in the library | Embedder, notes | AUC 0.91–0.96 |
| Voice | A passage does not sound like the rest | Style embedder | StyleDistance 3 of 3; general embedders 3 of 9 |
| Ending on topic | The conclusion addresses the opening | Embedder | Detects unrelated endings only |
| Ending stance | The conclusion agrees with the thesis | Generator (3.9) | Not yet run |
| Structure | Where the sections fall | Embedder | Trivial case only |

## 5. Verdicts

| Badge | Events behind it |
|---|---|
| Book | Predictable run |
| Stumble | Surprisal spike or ambiguous reference |
| Sets up, pays off, dangling | Promise opened, delivered, or open when the conclusion starts |
| Off-thesis, tangent | Drift, flow break and unused paragraph together; two of the three for a tangent |
| Said already | Redundancy |
| Filler | Filler |
| Hedged, voice shift | Tone, voice |
| Hanging claim | Doubt, with no coverage nearby |
| Doesn't hold | Unsound step, see [addendum 3](lovm-addendum-3.md) |
| Decision | A question the writer has asked of every draft, see [addendum 4](lovm-addendum-4.md) |
| Great, brilliant | Surprising and depended on; provisional until the draft is complete |
| Turning point | The paragraph where thesis likelihood jumps |

## 6. Implementation tasks

Grouped by milestone, in build order. Each milestone leaves something usable; tasks within one are listed in dependency order.

### M1. Reader role

- **R1** Types: the `Reader` trait with its operations, `ReaderCapability`, reader identity, reader settings (enabled, engine, model, device).
- **R2** Worker kind for reading, with its residency permit and manager; request and event messages for token log-probabilities and continuation scoring.
- **R3** Python worker: load a causal language model; token log-probabilities with offsets and top alternatives; continuation scoring over a shared context; a capability report.
- **R4** Reader engine dispatch and catalogue: listing, download, per-model environment needs; the capability manifest exposed to the API and the UI.
- **R5** Prefix reuse in the Python worker.

### M2. Session, registry and first signals

- **S1** Segmentation of a document into paragraphs, sentences and tokens with ids that survive edits.
- **S2** Analysis session: caches, the three cadences, cancellation, the event stream to the UI.
- **S3** Signal registry: the entry shape, availability from capabilities, within-document normalisation.
- **S4** Embedder signals: flow, thesis drift, redundancy, filler, coverage, ending on topic, structure.
- **S5** Predictability: predictable runs, surprisal spikes, the expected continuation.
- **S6** Event types and the verdict mapping.
- **S7** The brief: stored with the document, with an editor.
- **S8** Windows for local signals, sized from the per-model memory measurement.
- **S9** Editor: badges after sentences, the explanation panel, tentative styling.

### M3. Reference sets and validation

- **V1** Reference-set format and the bundled sets: contrast pairs, labelled sets, control sets, host essays.
- **V2** Planters that insert or move text: unrelated paragraph, tangent, swapped words, hedged sentence, truncated enumeration.
- **V3** Planters that rewrite through the `Generator`: paraphrase, restating sentence, register rewrite, opposite conclusion.
- **V4** Validation run: scores with confidence bounds, tiers per configuration identity, recomputation when the configuration or set version changes.
- **V5** Settings: every signal with its availability, score and tier.
- **V6** Writer baseline: choosing the documents, per-signal baseline statistics, use as host texts.

### M4. Style embedder

- **E1** The second embedder slot: setting, identity, both models loaded in the embed worker.
- **E2** Voice signal.

### M5. Hidden states and readouts

- **H1** Reader operation for hidden states (layers, spans, pooled or per token) in the Python worker and the messages for it.
- **H2** Readouts: fitting directions and probes from reference sets, layer choice by cross-validation, the store per reader identity, applying them beside the reader.
- **H3** Signals: tone, doubt.
- **H4** Continuation-scoring signals: open promise, reference, audience, thesis likelihood.

### M6. Feature dictionaries

- **F1** Dictionary catalogue, download and loading; encoding beside the reader.
- **F2** Fit check at install.
- **F3** Feature finder and the binding store.
- **F4** Tone by feature bindings.

### M7. Dependency and reader state

- **D1** Reader operations for attention and input attribution.
- **D2** Signals: unused paragraph by attention and by removal, dependency ordering, reference by attention.
- **D3** Packed windows for document-level signals, with the section-then-paragraph pass.
- **D4** Reader state and the line, with its weights in one place.
- **D5** Editor: the line, lenses, the expected continuation at the caret.

### M8. Explanations and review

- **X1** `Generator` tasks: explain an event, margin remark, stance check.
- **X2** Ending stance, as an event fed by the stance check.
- **X3** Editor: margin remarks, review walkthrough, retry, draft comparison, dismissals.
