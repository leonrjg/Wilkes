"""A causal language model asked to read text, not write it.

Every operation is a forward pass (attribution adds a backward one) over a text
the host supplies. Offsets in and out are Unicode code points into that text,
which is what a Python string index is.
"""

import hashlib
import logging
import math
import os
import re
import threading
from bisect import bisect_right
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from functools import cached_property
from typing import Any, Dict, List, Optional, Sequence, Tuple

logger = logging.getLogger(__name__)

Span = Tuple[int, int]

#: Tokens of one forward pass that predict the next. Bounds the logits held at
#: once: vocabulary × this many rows.
CHUNK_TOKENS = 128

#: Tokens in one forward pass. A cancel waits for one such pass at most, so it
#: is kept well under what a large reader does in 3 s. Those that predict
#: nothing are read without the output head, which over a large vocabulary
#: costs as much as the rest of the model.
QUIET_CHUNK_TOKENS = 256

#: Least distance between two places a reading stops for a checkpoint alone.
CUT_TOKENS = 32

#: Most memory the checkpoints take, and the share of what is free they may.
CHECKPOINT_BYTES = 2 << 30
CHECKPOINT_SHARE = 8

#: Tokens, padding included, in one batch of short texts.
BATCH_TOKENS = 4096

#: Most alternatives kept for a token. A reading is reused by later requests,
#: so it records this many whatever the one that caused it asked for.
MAX_ALTERNATIVES = 8

#: Length of the text memory is measured on.
MEASURED_TOKENS = 1024

#: Named texts whose token records are kept.
MAX_READINGS = 8


class Cancelled(Exception):
    """The host withdrew the request being served."""


class Unsupported(Exception):
    """This model cannot do what was asked."""


class CancelToken:
    """Which request the host has withdrawn, set from the stdin thread."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._current: Optional[int] = None
        self._cancelled = False
        #: Withdrawn while not running: queued behind another request, or just
        #: finished. Ids are never reused, so one that finished is harmless.
        self._withdrawn: "deque[int]" = deque(maxlen=64)

    def begin(self, request_id: int) -> None:
        with self._lock:
            self._current = request_id
            self._cancelled = request_id in self._withdrawn

    def end(self) -> None:
        with self._lock:
            self._current = None
            self._cancelled = False

    def cancel(self, request_id: Optional[int]) -> None:
        """Withdraw `request_id`, or whatever is running when it is `None`."""
        with self._lock:
            if self._current is not None and request_id in (None, self._current):
                self._cancelled = True
            elif request_id is not None:
                self._withdrawn.append(request_id)

    def check(self) -> None:
        if self._cancelled:
            raise Cancelled()


#: One per process: a worker serves one request at a time.
cancel_token = CancelToken()


def pick_device(requested: str) -> str:
    import torch

    if requested != "auto":
        return requested
    if torch.cuda.is_available():
        return "cuda"
    if torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def overlapping(offsets: Sequence[Span], span: Span) -> List[int]:
    """The tokens any of whose characters fall inside `span`."""
    start, end = span
    return [i for i, (s, e) in enumerate(offsets) if e > s and s < end and e > start]


def breaks(text: str, offsets: Sequence[Span]) -> List[int]:
    """How many tokens come before each blank line of `text`.

    Texts part there: a question is put behind a draft after one, and a draft
    without one of its paragraphs goes on as it did up to one. So that is where
    a reading leaves the checkpoints others start from. Those close to the one
    before are passed over, but never the last.
    """
    ends = [end for _, end in offsets]
    places = [bisect_right(ends, blank.start()) for blank in re.finditer(r"\n\n+", text.rstrip())]
    kept: List[int] = []
    for place in places:
        if place - (kept[-1] if kept else 0) >= CUT_TOKENS or place == places[-1]:
            kept.append(place)
    return kept


@dataclass(eq=False)
class Checkpoint:
    """A point in a text that reading can go on from.

    Texts that start alike share the checkpoints up to where they part, so
    these form a tree. Each holds only what its tokens added to the states that
    grow with the text, beside a copy of those that do not.
    """

    parent: Optional["Checkpoint"]
    #: The tokens since `parent`.
    ids: List[int]
    #: Tokens from the start of the text.
    length: int
    #: The backend's, from [`Reader.saved`].
    state: Any = None
    #: What follows its last token, where that was asked for.
    last_logits: Any = None
    bytes: int = 0
    children: List["Checkpoint"] = field(default_factory=list)
    used: int = 0

    def states(self) -> List[Any]:
        """The states from the start of the text to here."""
        found = []
        at: Optional[Checkpoint] = self
        while at is not None and at.length:
            found.append(at.state)
            at = at.parent
        return found[::-1]


class Checkpoints:
    """Every point a reader can go on from, up to `limit` bytes of them."""

    def __init__(self, reader: "Reader", limit: int):
        self._reader = reader
        self._limit = limit
        self.clear()

    def clear(self) -> None:
        self.root = Checkpoint(None, [], 0)
        self.bytes = 0
        self._clock = 0

    def _touch(self, checkpoint: Checkpoint) -> None:
        self._clock += 1
        checkpoint.used = self._clock

    def all(self) -> List[Checkpoint]:
        """Every one but the root."""
        found, left = [], list(self.root.children)
        while left:
            found.append(left.pop())
            left.extend(found[-1].children)
        return found

    def nearest(self, ids: List[int], first: int) -> Checkpoint:
        """The furthest one `ids` can be read on from when each of `ids[first:]`
        is to be predicted: none past `first`, and one there must know what
        follows it."""
        best, left = self.root, [self.root]
        while left:
            at = left.pop()
            if at.length > first:
                continue
            if at.length > best.length and (at.length < first or at.last_logits is not None):
                best = at
            left.extend(
                child for child in at.children
                if child.ids == ids[at.length : child.length]
            )
        if best is not self.root:
            self._touch(best)
        return best

    def add(self, parent: Checkpoint, ids: List[int], cache: Any, logits: Any) -> Checkpoint:
        """The point `ids` after `parent`, where `cache` is now."""
        for child in parent.children:
            if child.ids == ids:
                if child.last_logits is None and logits is not None:
                    child.last_logits = logits
                    self._weigh(child)
                self._touch(child)
                return child
        added = Checkpoint(
            parent, ids, parent.length + len(ids),
            self._reader.saved(cache, parent.length), logits,
        )
        parent.children.append(added)
        self._weigh(added)
        self._touch(added)
        while self.bytes > self._limit and self._drop_oldest(added):
            pass
        return added

    def _weigh(self, checkpoint: Checkpoint) -> None:
        self.bytes -= checkpoint.bytes
        checkpoint.bytes = self._reader.state_bytes(checkpoint.state, checkpoint.last_logits)
        self.bytes += checkpoint.bytes

    def _drop_oldest(self, reading: Checkpoint) -> bool:
        """Forget the one longest unused, but not where a reading is. One that
        a single other goes on from leaves it what it needs; one that several
        go on from stays until they are gone."""
        droppable = [c for c in self.all() if len(c.children) < 2 and c is not reading]
        if not droppable:
            return False
        oldest = min(droppable, key=lambda c: c.used)
        siblings = oldest.parent.children
        siblings.remove(oldest)
        self.bytes -= oldest.bytes
        for child in oldest.children:
            child.state = self._reader.joined(oldest.state, child.state)
            child.ids = oldest.ids + child.ids
            child.parent = oldest.parent
            siblings.append(child)
            self._weigh(child)
        return True


@dataclass
class TokenRecord:
    logprob: float
    alternatives: List[Tuple[int, float]]
    entropy: float = 0.0


@dataclass
class Reading:
    """How expected each token of one text was."""

    #: The text as far as it has been read.
    ids: List[int] = field(default_factory=list)
    #: The first token recorded, the anchor having no probability.
    first: int = 1
    #: `records[i]` is of `ids[first + i]`.
    records: List[TokenRecord] = field(default_factory=list)

    def kept_for(self, ids: List[int], first: int) -> "Reading":
        """What of this holds for `ids`, recorded from `first` on."""
        if first < self.first:
            return Reading(first=first)
        shared = 0
        for have, want in zip(self.ids, ids):
            if have != want:
                break
            shared += 1
        records = self.records[first - self.first : max(0, shared - self.first)]
        return Reading(ids[:shared], first, records)


class Reader:
    """One loaded causal language model and the readings it can extend.

    How a text is read — its offsets, what is kept of it and extended, what is
    scored — is here and the same for every backend. A backend runs the model:
    it supplies the methods under "The backend", and may add operations.

    `device` is where torch tensors handed to readouts and dictionaries live,
    whatever runs the model itself.
    """

    operations: List[str] = ["token_logprobs", "continuations", "hidden_states"]

    #: A context shorter than this is read again with each of its candidates, in
    #: one batch, where the backend's `score` makes that faster than reading it
    #: once and going on from there for each.
    shared_context_tokens = 64

    #: Tokens, padding included, of the texts gone on with side by side. Nought
    #: takes one at a time.
    side_by_side_tokens = 0

    def __init__(self, model_id: str, tokenizer: Any, device: str, revision: str):
        self.model_id = model_id
        self.tokenizer = tokenizer
        self.device = device
        self.revision = revision
        self.readings: "OrderedDict[str, Reading]" = OrderedDict()
        self.anchor = self._anchor_token()
        self.attention_layers: List[int] = []
        self.prefix_reuse = True
        self.layer_count = 0
        self.hidden_size = 0
        self.context_length = 0

    # ── The backend ──────────────────────────────────────────────────────────

    def step(self, ids: List[int], cache: Any, keep: int) -> Tuple[Any, Any]:
        """The logits of the last `keep` of `ids` read after `cache`, and the
        cache then. The output head runs on those alone; with none kept the
        logits are `None`."""
        raise NotImplementedError

    def step_at(self, ids: List[int], cache: Any, rows: List[int]) -> Tuple[Any, Any]:
        """As [`step`], with the logits of the chosen `rows` of `ids`."""
        raise NotImplementedError

    def whole(self, ids: List[int]) -> Any:
        """Logits of each of `ids`, keeping no state."""
        raise NotImplementedError

    def saved(self, cache: Any, since: int) -> Any:
        """The state of `cache`, which reading on does not change: what grows
        with the text only from the token `since` on, the rest as it is."""
        raise NotImplementedError

    def joined(self, earlier: Any, later: Any) -> Any:
        """Two saved states, one going on where the other ends, as one."""
        raise NotImplementedError

    def restored(self, states: List[Any]) -> Any:
        """A cache of its own from saved states that go on from each other."""
        raise NotImplementedError

    def state_bytes(self, state: Any, logits: Any) -> int:
        raise NotImplementedError

    def available_bytes(self) -> int:
        """The memory there is for the reader beside its weights."""
        raise NotImplementedError

    def side_by_side(self, caches: List[Any]) -> Any:
        """One cache of which each of `caches` is a row."""
        (cache,) = caches
        return cache

    def step_each(self, tokens: List[int], cache: Any) -> Tuple[Any, Any]:
        """One token further in each row: the logits after it, and the cache."""
        (token,) = tokens
        return self.step([token], cache, 1)

    def stack(self, rows: List[Any]) -> Any:
        """Single rows of logits as one array."""
        raise NotImplementedError

    def last_row(self, rows: Any) -> Any:
        """The last of `rows` in storage of its own: a view would keep them all."""
        raise NotImplementedError

    def chosen(self, logits: Any, targets: List[int]) -> List[float]:
        """The log-probability of each target, given the logits that predict it."""
        raise NotImplementedError

    def records(self, logits: Any, targets: List[int]) -> List[TokenRecord]:
        """How expected each target is, given the logits that predict it."""
        raise NotImplementedError

    def likeliest(self, rows: Any) -> List[Tuple[int, float]]:
        """The most probable token of each row and its log-probability."""
        raise NotImplementedError

    def score(self, batch: List[Tuple[Any, List[int], int]]) -> List[List[float]]:
        """For each `(_, ids, first)`: the log-probability of each of `ids[first:]`."""
        return [
            self.chosen(self.whole(ids)[first - 1 : len(ids) - 1], ids[first:])
            for _, ids, first in batch
        ]

    def span_states(self, items: List[dict], layers: List[int], visit: Any) -> None:
        """Run `visit(row, offsets, {layer: states})` for every item, where
        `states` holds one float row per token of the item, anchor included."""
        raise NotImplementedError

    def attention(
        self, text: str, queries: List[Span], keys: List[Span], layers: Optional[List[int]]
    ) -> List[List[float]]:
        return self.attention_batch([{"text": text, "queries": queries, "keys": keys}], layers)[0]

    def attention_batch(self, items: List[dict], layers: Optional[List[int]]) -> list:
        raise Unsupported(f"'{self.model_id}' exposes no attention on this engine")

    def attribution(self, text: str, target: Span, sources: List[Span]) -> List[float]:
        raise Unsupported(f"'{self.model_id}' attributes nothing on this engine")

    def precision(self) -> str:
        raise NotImplementedError

    def resident_bytes(self) -> int:
        """What the loaded weights occupy."""
        raise NotImplementedError

    def measure_memory(self) -> Tuple[int, int]:
        """Bytes one more token of context costs, and the bytes there are."""
        raise NotImplementedError

    # ── What the model is ────────────────────────────────────────────────────

    def _anchor_token(self) -> int:
        """What stands before the first token, so that it too has a probability.

        A model without a beginning-of-text token separates documents with its
        end-of-text one, which is as close to "a text starts here" as it knows.
        """
        for name in ("bos_token_id", "eos_token_id"):
            token = getattr(self.tokenizer, name, None)
            if token is not None:
                return int(token)
        raise Unsupported(f"'{self.model_id}' has no token that starts a text")

    def capability(self) -> dict:
        operations = list(self.operations)
        if self.attention_layers:
            operations.append("attention")
        if self.prefix_reuse:
            operations.append("prefix_reuse")
        per_token, available = self.measure_memory()
        return {
            "operations": operations,
            "layers": self.layer_count,
            "attention_layers": self.attention_layers,
            "hidden_size": self.hidden_size,
            "context_length": self.context_length,
            "precision": self.precision(),
            "revision": self.revision,
            "tokenizer": type(self.tokenizer).__name__,
            "device": self.device,
            "resident_bytes": self.resident_bytes(),
            "bytes_per_token": per_token,
            "available_bytes": available,
        }

    # ── Tokens ───────────────────────────────────────────────────────────────

    def encode(self, text: str) -> Tuple[List[int], List[Span]]:
        """The tokens of `text` behind the anchor, and where each one sits."""
        if not getattr(self.tokenizer, "is_fast", False):
            raise Unsupported(f"The tokenizer of '{self.model_id}' does not report offsets")
        encoded = self.tokenizer(
            text, add_special_tokens=False, return_offsets_mapping=True
        )
        ids = [self.anchor, *encoded["input_ids"]]
        offsets = [(0, 0), *((int(s), int(e)) for s, e in encoded["offset_mapping"])]
        if len(ids) > self.context_length:
            raise Unsupported(
                f"The text has {len(ids)} tokens and '{self.model_id}' reads "
                f"{self.context_length}"
            )
        return ids, offsets

    def token_text(self, token: int) -> str:
        return self.tokenizer.decode([token])

    # ── Reading on from a checkpoint ─────────────────────────────────────────

    @cached_property
    def checkpoints(self) -> Checkpoints:
        return Checkpoints(
            self, min(CHECKPOINT_BYTES, self.available_bytes() // CHECKPOINT_SHARE)
        )

    def read_on(
        self,
        start: Checkpoint,
        ids: List[int],
        stop: int,
        first: int,
        judge: Any,
        cuts: Sequence[int] = (),
        keep: int = 0,
        passed: Any = lambda *_: None,
    ) -> Tuple[Any, Any]:
        """Read `ids` from `start` up to `stop`, with what `judge` makes of the
        logits behind each token of `ids[first : stop + 1]` given to `passed`,
        pass by pass. Returns the cache and the logits there, the latter only
        when `first` is no further than `stop`.

        Only the tokens that predict a wanted one, and the last of a pass, are
        put through the output head. A pass ends at each of `cuts`, and one that
        ends no further than `keep` leaves a checkpoint.
        """
        position, logits = start.length, start.last_logits
        if first <= position < min(len(ids), stop + 1):
            passed(position, judge(self.stack([logits]), [ids[position]]))
        cache = self.restored(start.states()) if 0 < position < stop else None
        while position < stop:
            cancel_token.check()
            cut = next((c for c in cuts if c > position), stop)
            unasked = min(first - 1, stop) - position
            if unasked > 0 and (position + unasked >= min(cut, stop) or unasked >= QUIET_CHUNK_TOKENS):
                end = min(position + min(QUIET_CHUNK_TOKENS, unasked), cut, stop)
                _, cache = self.step(ids[position:end], cache, 0)
                logits, judged = None, []
            else:
                skipped = max(0, unasked)
                end = min(position + QUIET_CHUNK_TOKENS, position + skipped + CHUNK_TOKENS, cut, stop)
                rows, cache = self.step(ids[position:end], cache, end - position - skipped)
                logits = self.last_row(rows)
                targets = ids[position + skipped + 1 : end + 1]
                judged = judge(rows[: len(targets)], targets) if targets else []
            position = end
            if position <= keep:
                start = self.checkpoints.add(start, ids[start.length : position], cache, logits)
            passed(position, judged)
        if cache is None and position:
            cache = self.restored(start.states())
        return cache, logits

    def _read_whole(self, ids: List[int], first: int = 1) -> Tuple[List[TokenRecord], Any]:
        """One pass over everything, for a model whose state cannot be saved:
        a record for each of `ids[first:]`, and the logits after the last."""
        rows = self.whole(ids)
        records: List[TokenRecord] = []
        for start in range(first - 1, len(ids) - 1, CHUNK_TOKENS):
            cancel_token.check()
            targets = ids[start + 1 : start + 1 + CHUNK_TOKENS]
            records.extend(self.records(rows[start : start + len(targets)], targets))
        return records, self.last_row(rows)

    def _record(
        self, ids: List[int], first: int, cuts: List[int], key: Optional[str], ahead: bool
    ) -> Tuple[List[TokenRecord], Any, Any]:
        """A record for each of `ids[first:]`, then the cache and the logits
        after the last token where `ahead` asks for them."""
        if not self.prefix_reuse:
            records, logits = self._read_whole(ids, first)
            return records, None, logits
        reading = self.readings.pop(key, Reading()).kept_for(ids, first)
        if key is not None:
            self.readings[key] = reading
            while len(self.readings) > MAX_READINGS:
                self.readings.popitem(last=False)
        wanted = max(first, len(reading.ids))
        if wanted >= len(ids) and not ahead:
            return reading.records, None, None
        wanted = min(wanted, len(ids))

        def passed(position: int, records: List[TokenRecord]) -> None:
            # True after every pass, not only the last: a cancel can end it at
            # any. The last row of a pass has judged the token after it.
            reading.records.extend(records)
            reading.ids = ids[: max(position, reading.first + len(reading.records))]

        cache, logits = self.read_on(
            self.checkpoints.nearest(ids, wanted) if key is not None else self.checkpoints.root,
            ids, len(ids), wanted, self.records, cuts,
            len(ids) if key is not None else 0, passed,
        )
        return reading.records, cache, logits

    # ── Operations ───────────────────────────────────────────────────────────

    def token_logprobs(
        self, context: str, text: str, alternatives: int, expect: int, key: Optional[str]
    ) -> dict:
        """How expected each token of `text` is after `context`, and what the
        model expects next."""
        if alternatives > MAX_ALTERNATIVES:
            raise ValueError(f"At most {MAX_ALTERNATIVES} alternatives are kept")
        ids, offsets = self.encode(context + text)
        base = len(context)
        # With no text there is nothing to record, only a next token to predict.
        first = next((i for i in range(1, len(ids)) if offsets[i][1] > base), len(ids))
        cuts = breaks(context + text, offsets)
        records, cache, logits = self._record(ids, first, cuts, key, expect > 0)
        tokens = []
        for index in range(first, len(ids)):
            start, end = offsets[index]
            record = records[index - first]
            tokens.append({
                "start": max(start, base) - base,
                "end": end - base,
                "logprob": record.logprob,
                "entropy": record.entropy,
                "alternatives": [
                    {"text": self.token_text(token), "logprob": logprob}
                    for token, logprob in record.alternatives[:alternatives]
                ],
            })
        expected = None
        if expect > 0:
            (expected,) = self._go_on([ids], cache, self.stack([logits]), expect)
        return {"tokens": tokens, "expected": expected}

    def expectations(self, contexts: List[str], count: int) -> List[Optional[dict]]:
        """The likeliest continuation of each context."""
        results: List[Optional[dict]] = [None] * len(contexts)
        entries = []
        for row, context in enumerate(contexts):
            ids, offsets = self.encode(context)
            entries.append((row, ids, breaks(context, offsets)))
        for batch in self._batches(entries, self.side_by_side_tokens):
            caches, after = [], []
            for _, ids, cuts in batch:
                if self.prefix_reuse:
                    cache, logits = self.read_on(
                        self.checkpoints.nearest(ids, len(ids)), ids, len(ids), len(ids),
                        self.chosen, cuts, cuts[-1] if cuts else 0,
                    )
                else:
                    cache, logits = None, self._read_whole(ids, len(ids))[1]
                caches.append(cache)
                after.append(logits)
            texts = [ids for _, ids, _ in batch]
            found = self._go_on(texts, self.side_by_side(caches), self.stack(after), count)
            for (row, _, _), expected in zip(batch, found):
                results[row] = expected
        return results

    def _go_on(
        self, texts: List[List[int]], cache: Any, rows: Any, count: int
    ) -> List[Optional[dict]]:
        """The likeliest continuation of each text, up to `count` tokens or the
        end of a line. `cache` and `rows` are where the texts end, row by row.

        A line may end inside a token, as after a full stop: what that has
        before the break is part of the text, and not counted as a token."""
        chosen: List[List[int]] = [[] for _ in texts]
        totals = [0.0] * len(texts)
        ends = [""] * len(texts)
        going = [True] * len(texts)
        stops = {self.anchor, getattr(self.tokenizer, "eos_token_id", None)}
        while True:
            cancel_token.check()
            found = self.likeliest(rows)
            for row, (token, value) in enumerate(found):
                if not going[row]:
                    continue
                if token in stops or "\n" in self.token_text(token):
                    going[row] = False
                    if token not in stops:
                        ends[row] = self.token_text(token).split("\n")[0]
                    continue
                chosen[row].append(token)
                totals[row] += value
                going[row] = (
                    len(chosen[row]) < count
                    and len(texts[row]) + len(chosen[row]) <= self.context_length
                )
            if not any(going):
                break
            if self.prefix_reuse:
                # One that has ended is stepped along with the rest, unheard.
                rows, cache = self.step_each([token for token, _ in found], cache)
            else:
                rows = self.stack([self._read_whole([*texts[0], *chosen[0]], len(texts[0]))[1]])
        return [
            {"text": self.tokenizer.decode(ids) + end, "logprob": total, "tokens": len(ids)}
            if ids or end else None
            for ids, total, end in zip(chosen, totals, ends)
        ]

    def share_context(self, encoded, shared, cuts, count):
        return self.prefix_reuse and shared >= max(1, self.shared_context_tokens)

    def continuations(self, items: List[dict]) -> List[List[dict]]:
        """The log-probability of each candidate after its item's context."""
        results: List[List[Optional[dict]]] = [[None] * len(i["candidates"]) for i in items]
        batched: List[Tuple[Tuple[int, int], List[int], int]] = []
        for row, item in enumerate(items):
            cancel_token.check()
            context, candidates = item["context"], item["candidates"]
            encoded, cuts = [], []
            for candidate in candidates:
                cancel_token.check()
                if not candidate:
                    raise ValueError("A candidate continuation is empty")
                ids, offsets = self.encode(context + candidate)
                first = next(i for i, (_, end) in enumerate(offsets) if end > len(context))
                encoded.append((ids, first))
                cuts = breaks(context, offsets)
            shared = min((first for _, first in encoded), default=0)
            for ids, _ in encoded[1:]:
                while ids[:shared] != encoded[0][0][:shared]:
                    shared -= 1
            if self.share_context(encoded, shared, cuts, len(items)):
                for column, logprobs in enumerate(self._after_context(encoded, shared, cuts)):
                    results[row][column] = {"logprob": sum(logprobs), "tokens": len(logprobs)}
            else:
                batched.extend(
                    ((row, column), ids, first) for column, (ids, first) in enumerate(encoded)
                )
        for batch in self._batches(batched, BATCH_TOKENS):
            cancel_token.check()
            for ((row, column), _, _), values in zip(batch, self.score(batch), strict=True):
                results[row][column] = {"logprob": sum(values), "tokens": len(values)}
        return results

    def _after_context(
        self, encoded: List[Tuple[List[int], int]], shared: int, cuts: List[int]
    ) -> List[List[float]]:
        """For each `(ids, first)`, which have `shared` tokens in common: the
        log-probability of each of `ids[first:]`. What they share is read once."""
        keep = cuts[-1] if cuts and cuts[-1] <= shared else 0

        def scored(start: Checkpoint, ids: List[int], first: int, **places: Any) -> List[float]:
            found: List[float] = []
            # The last token predicts nothing and is not read.
            self.read_on(
                start, ids, len(ids) - 1, first, self.chosen,
                passed=lambda _, logprobs: found.extend(logprobs), **places,
            )
            return found

        if len(encoded) == 1:
            ids, first = encoded[0]
            return [scored(self.checkpoints.nearest(ids, first), ids, first, cuts=cuts, keep=keep)]
        prefix = encoded[0][0][:shared]
        cache, logits = self.read_on(
            self.checkpoints.nearest(prefix, shared), prefix, shared, shared,
            self.chosen, cuts, keep,
        )
        # A one-token answer needs only the last distribution. In particular,
        # paragraph-break choices need no copies of the full attention cache.
        if all(len(ids) == shared + 1 for ids, _ in encoded):
            row = self.stack([logits])
            return [self.chosen(row, [ids[-1]]) for ids, _ in encoded]
        fork = Checkpoint(None, prefix, shared, self.saved(cache, 0), logits)
        return [scored(fork, ids, first) for ids, first in encoded]

    def judgements(self, items: List[dict], answers: List[str]) -> List[List[List[float]]]:
        """Per item and place, the log of each answer's chance among them all.
        Each answer is told by its first token.

        The text is read as it stands, with no anchor before it: its format
        says how a text starts. What precedes the places is kept, and so is what
        precedes each point of `shared`, so that a text that goes on differently
        from there is read from there.
        """
        told_by = [
            self.tokenizer(answer, add_special_tokens=False)["input_ids"][0]
            for answer in answers
        ]
        if len(told_by) < 2 or len(set(told_by)) != len(told_by):
            raise ValueError(f"The answers {answers} are not told apart by their first token")
        results = []
        for item in items:
            cancel_token.check()
            ids, offsets = self.encode(item["text"])
            ids, offsets = ids[1:], offsets[1:]
            wanted = [tokens_before(offsets, place) for place in item["places"]]
            if not wanted or sorted(set(wanted)) != wanted:
                raise ValueError("The places to judge at must be given in order, and at least one")
            # A point inside a token is one the texts are not the same up to.
            ends = [end for _, end in offsets]
            stops = [bisect_right(ends, point) for point in item.get("shared", ())]
            chances: List[List[float]] = []

            def judge(logits: Any) -> None:
                columns = self.stack([logits[:, token] for token in told_by]).tolist()
                for row in zip(*columns):
                    top = max(row)
                    total = top + math.log(sum(math.exp(value - top) for value in row))
                    chances.append([value - total for value in row])

            if not self.prefix_reuse:
                rows = self.whole(ids[: wanted[-1]])
                judge(self.stack([rows[count - 1] for count in wanted]))
                results.append(chances)
                continue
            start = self.checkpoints.nearest(ids, wanted[0] - 1)
            position = start.length
            cache = self.restored(start.states()) if position else None
            while position < wanted[-1]:
                cancel_token.check()
                end = min(
                    position + QUIET_CHUNK_TOKENS, wanted[-1],
                    *(stop for stop in stops if stop > position),
                )
                rows = [count - 1 - position for count in wanted if position < count <= end]
                logits, cache = self.step_at(ids[position:end], cache, rows)
                if rows:
                    judge(logits)
                position = end
                start = self.checkpoints.add(start, ids[start.length : position], cache, None)
            results.append(chances)
        return results

    def _batches(self, entries: List[tuple], limit: int) -> List[List[tuple]]:
        """Entries `(_, ids, ...)` grouped so that no batch of several holds
        more than `limit` tokens, padding included."""
        batches: List[List[tuple]] = []
        for entry in sorted(entries, key=lambda e: len(e[1])):
            if not batches or (len(batches[-1]) + 1) * len(entry[1]) > limit:
                batches.append([])
            batches[-1].append(entry)
        return batches

    def hidden_states(self, items: List[dict], layers: List[int], pooled: bool) -> List[dict]:
        """Per item, span and layer: the mean vector, or one per token."""
        results: List[Optional[dict]] = [None] * len(items)

        def visit(row: int, offsets: List[Span], states: Dict[int, Any]) -> None:
            spans = []
            for span in items[row]["spans"]:
                tokens = span_tokens(offsets, span)
                spans.append([
                    [states[layer][tokens].mean(dim=0).tolist()]
                    if pooled else states[layer][tokens].tolist()
                    for layer in layers
                ])
            results[row] = {"spans": spans}

        self.span_states(items, layers, visit)
        return results


def tokens_before(offsets: Sequence[Span], place: int) -> int:
    """How many tokens come before `place`, which has to part two of them."""
    count = bisect_right([end for _, end in offsets], place)
    if not count or offsets[count - 1][1] != place:
        raise ValueError(f"The place {place} is inside a token")
    return count


def span_tokens(offsets: List[Span], span: Span) -> List[int]:
    tokens = overlapping(offsets, (int(span[0]), int(span[1])))
    if not tokens:
        raise ValueError(f"The span {tuple(span)} holds no token")
    return tokens


def loaded_revision(model_id: str) -> str:
    """Which version of the weights a load of `model_id` just used.

    Everything measured on a reader is stored under this, so it is never
    guessed: the cache names the commit, and a directory is told by its files.
    """
    if os.path.isdir(model_id):
        digest = hashlib.sha256()
        for entry in sorted(os.scandir(model_id), key=lambda e: e.name):
            if entry.is_file():
                stat = entry.stat()
                digest.update(f"{entry.name}:{stat.st_size}:{stat.st_mtime_ns};".encode())
        return f"files-{digest.hexdigest()[:40]}"
    from huggingface_hub import try_to_load_from_cache

    path = try_to_load_from_cache(model_id, "config.json")
    if not isinstance(path, str):
        raise Unsupported(f"Cannot tell which revision of '{model_id}' was loaded")
    return os.path.basename(os.path.dirname(path))


def load_reader(
    engine: str,
    model_id: str,
    device: str,
    ignore_repo_code: bool,
    quantise: Optional[int] = None,
) -> Reader:
    """The reader of `engine`, its weights taken down to `quantise` bits where
    that is asked for. Each backend's library is imported only when it is the
    one asked for: an environment holds what its engine needs."""
    if engine == "transformers":
        from .transformers_reading import load
    elif engine == "mlx":
        from .mlx_reading import load
    else:
        raise ValueError(f"Unknown reader engine {engine!r}")
    return load(model_id, device, ignore_repo_code, quantise)
