# LOVM: look-over-my-shoulder editor assistance

LOVM reads a draft the way a first-time reader would and reports what happened to that reader: where they were surprised, what they are still waiting for, what they did not know, where they lost the thread. It shows this in the editor as a verdict on each sentence, remarks in the margin, and one line across the piece.

It is built from model-agnostic components. A model is described by what it can provide; a signal states what it needs; whatever a given model supports is measured on that model and shown accordingly.

## 1. How it fits together

```
signals  ->  events  ->  verdicts and reader state  ->  editor surfaces
```

- **Signal**: one measurement from one source, over tokens, sentences, paragraphs or the whole document.
- **Event**: something that happened at a span ("a promise opened", "this term is unfamiliar"), with the signals that support it.
- **Verdict**: the badge a sentence gets, derived from its events.
- **Reader state**: what the reader holds at a position: inferred thesis, open promises, unresolved references, unknown terms, assumed audience.

Signal sources are the three model roles: the existing `Embedder` and `Generator`, and a new `Reader` (3.1).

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

- **`ReaderCapability`**: what a model on an engine provides, known without loading it, in the manner of `EmbedderCapability`: which operations, how many layers, which layers expose attention, context length, size.
- **Reader identity**: engine, model, artifact revision, precision or quantisation, tokenizer. Everything fitted or measured against a reader (readouts, feature bindings, tiers) is stored under this identity, as embedding indexes are under `EmbeddingSpaceIdentity`.
- A reader and a generator backed by the same weights can share one resident model.

### 3.2 Feature dictionaries (sparse autoencoders)

First-party support for dictionaries that decompose a reader's hidden states into sparse features.

- **Catalogue entry**: the reader it was trained on, repository, layers covered, width, sparsity, hook point, tensor layout.
- **Encode**: hidden states at a layer in, sparse feature activations out. It runs beside the reader, so only the requested features for the requested spans leave the worker.
- **Fit check**: the share of hidden-state variance a dictionary reconstructs on the installed reader, measured at install. This covers a reader that differs from the one the dictionary was trained on, such as a quantised or fine-tuned variant.
- **Feature finder**: dictionaries ship without labels, so a named concept (hedging, unfamiliar term) is bound to features by running a contrast set (3.4) and keeping the features that separate it on held-out items. Bindings are stored per reader identity and dictionary, with their held-out score.

### 3.3 Readouts

Linear readouts over hidden states, for concepts that do not need a dictionary.

- **Direction**: the difference of class means over a contrast set.
- **Probe**: a logistic classifier over a labelled set.
- Both are fitted per reader identity from the reference sets, with the layer chosen by cross-validation, and stored with their held-out score. Applying one returns a number per span and runs beside the reader.

### 3.4 Reference sets

Versioned data shipped with Wilkes, used to fit readouts, find features and validate signals.

- **Contrast pairs**: hedged and direct, abstract and concrete, and further tone axes.
- **Labelled sets**: real and invented terms, true and false statements, beginner and expert explanations.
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
- **Claim check**: whether a flagged claim is supported by the library or the notes.

### 3.10 Editor surfaces

In the document editor:

- a badge after each sentence, solid for established events and outlined for tentative ones;
- margin remarks beside the sentences that caused them;
- the line above the text, with a point per sentence, linked to the text both ways;
- lenses that tint the text by one signal (predictability, a tone feature, what a chosen sentence depends on);
- the expected continuation at the caret;
- an explanation for the selected sentence: its events, the evidence, and how many sources agree;
- a review walkthrough of the sentences that changed the reader state;
- retry: rewrite a flagged sentence and see it graded again;
- draft comparison: badges that appeared, cleared or changed between two versions;
- dismissing a badge with a reason, kept with the document;
- the brief editor, and a switch for tentative signals.

## 4. Signal catalogue

First-pass results are from `Qwen3.5-2B-Base` and three embedding models on small hand-written texts with planted flaws; they indicate whether a signal can work, and the validation in 3.6 replaces them.

| Signal | Claim | Needs | First pass |
|---|---|---|---|
| Predictability | This run is what anyone would write; this token is a stumble | Token log-probabilities | Clichés lower in 17 of 17 pairs; word-order errors raised surprisal in 98% |
| Open promise | An enumerated promise is open or delivered | Continuation scoring | 0.85 while open, 0.01 once delivered |
| Reference (readout) | A pronoun has more than one plausible antecedent | Continuation scoring | AUC 0.89 |
| Reference (attention) | Same | Attention | AUC 0.79, biased to the nearer noun |
| Term familiarity | The reader does not know this term | Hidden states, probe; or feature binding | 97.5–100% on unseen terms and a new sentence frame |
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
| Stumble | Surprisal spike, ambiguous reference, or unfamiliar term with no definition nearby |
| Sets up, pays off, dangling | Promise opened, delivered, or open when the conclusion starts |
| Off-thesis, tangent | Drift, flow break and unused paragraph together; two of the three for a tangent |
| Said already | Redundancy |
| Filler | Filler |
| Hedged, voice shift | Tone, voice |
| Hanging claim | Doubt, with no coverage nearby |
| Great, brilliant | Surprising and depended on; provisional until the draft is complete |
| Turning point | The paragraph where thesis likelihood jumps |

## 6. Build order

1. **Reader role**: capability, identity, engine dispatch, worker role; token log-probabilities and continuation scoring on the first engine.
2. **Session and registry**: segmentation, caches, scheduling, the signal registry; the embedder signals and predictability; events, verdicts, and badges with an explanation panel in the editor.
3. **Reference sets and validation**: planters, the validation run, tiers, the settings listing.
4. **Hidden states and readouts**: term familiarity, tone directions, doubt; the continuation-scoring signals (promises, reference, audience, thesis likelihood).
5. **Feature dictionaries**: catalogue, encode, fit check, feature finder; tone and term familiarity by features.
6. **Dependency and reader state**: attention, removal tests, input attribution; reader state, the line, lenses.
7. **Explanations and review**: the `Generator` tasks; margin remarks, review walkthrough, retry, draft comparison, dismissals.

## 7. Open questions

- Which engine implements `Reader` first. The Python worker's stack exposes every operation; the others would report a subset.
- The score bands that separate the three tiers.
- Whether the style embedder is a second embedder slot or a role on the existing one.
- How long documents are windowed when a reader's memory grows with length (18 GB at 4,000 tokens for the 2B model at full precision on a 24 GB machine).
