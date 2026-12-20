"""A causal language model asked to read text, not write it.

Every operation is a forward pass (attribution adds a backward one) over a text
the host supplies. Offsets in and out are Unicode code points into that text,
which is what a Python string index is.
"""

import hashlib
import logging
import os
import threading
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

logger = logging.getLogger(__name__)

Span = Tuple[int, int]

#: Tokens put through the model in one forward pass of a long text. Also the
#: distance between the points a text can be re-read from, and what bounds the
#: logits held at once: vocabulary × this many rows.
CHUNK_TOKENS = 128

#: Tokens, padding included, in one batch of short texts.
BATCH_TOKENS = 4096

#: Most alternatives kept for a token. A reading is reused by later requests,
#: so it records this many whatever the one that caused it asked for.
MAX_ALTERNATIVES = 8

#: Length of the text memory is measured on.
MEASURED_TOKENS = 1024

#: Texts whose readings are kept for extension.
MAX_READINGS = 4

#: A context shorter than this is read again with each continuation, in one
#: batch, which is faster than extending a saved reading once per candidate.
SHARED_CONTEXT_TOKENS = 64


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


@dataclass
class Checkpoint:
    """A point in a text the reading can resume from."""

    length: int
    cache: Any
    last_logits: Any


@dataclass
class TokenRecord:
    logprob: float
    alternatives: List[Tuple[int, float]]


@dataclass
class Reading:
    """What has been read of one text."""

    ids: List[int] = field(default_factory=list)
    #: `records[i]` is how expected `ids[i + 1]` was: the anchor has none.
    records: List[TokenRecord] = field(default_factory=list)
    checkpoints: List[Checkpoint] = field(default_factory=list)


class Reader:
    """One loaded causal language model and the readings it can extend.

    How a text is read — its offsets, what is kept of it and extended, what is
    scored — is here and the same for every backend. A backend runs the model:
    it supplies the methods under "The backend", and may add operations.

    `device` is where torch tensors handed to readouts and dictionaries live,
    whatever runs the model itself.
    """

    operations: List[str] = ["token_logprobs", "continuations", "hidden_states"]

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

    def step(self, ids: List[int], cache: Any) -> Tuple[Any, Any]:
        """Logits of each of `ids` read after `cache`, and the cache then."""
        raise NotImplementedError

    def whole(self, ids: List[int]) -> Any:
        """Logits of each of `ids`, keeping no state."""
        raise NotImplementedError

    def snapshot(self, cache: Any) -> Any:
        """A copy of `cache` that reading on does not change."""
        raise NotImplementedError

    def share_storage(self, checkpoints: List[Checkpoint]) -> None:
        """Let earlier checkpoints use the storage of the last."""

    def stack(self, first: Any, rest: Any) -> Any:
        """`first`, one row of logits, in front of the rows of `rest`."""
        raise NotImplementedError

    def records(self, logits: Any, targets: List[int]) -> List[TokenRecord]:
        """How expected each target is, given the logits that predict it."""
        raise NotImplementedError

    def likeliest(self, logits: Any) -> Tuple[int, float]:
        """The most probable next token and its log-probability."""
        raise NotImplementedError

    def score(self, batch: List[Tuple[Any, List[int], int]]) -> List[List[TokenRecord]]:
        """For each `(_, ids, first)`: the records of `ids[first:]`."""
        return [
            self.records(self.whole(ids)[first - 1 : len(ids) - 1], ids[first:])
            for _, ids, first in batch
        ]

    def span_states(self, items: List[dict], layers: List[int], visit: Any) -> None:
        """Run `visit(row, offsets, {layer: states})` for every item, where
        `states` holds one float row per token of the item, anchor included."""
        raise NotImplementedError

    def attention(
        self, text: str, queries: List[Span], keys: List[Span], layers: Optional[List[int]]
    ) -> List[List[float]]:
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

    # ── Reading with a saved prefix ──────────────────────────────────────────

    def extend(self, reading: Reading, ids: List[int]) -> Any:
        """Bring `reading` to `ids`, reusing what they share. Returns the logits
        that follow the last token."""
        shared = 0
        for have, want in zip(reading.ids, ids):
            if have != want:
                break
            shared += 1
        reading.checkpoints = [c for c in reading.checkpoints if c.length <= shared]
        reading.records = reading.records[: max(0, shared - 1)]
        reading.ids = reading.ids[:shared]

        if reading.checkpoints:
            last = reading.checkpoints[-1]
            position, cache, logits = last.length, self.snapshot(last.cache), last.last_logits
        else:
            position, cache, logits = 0, None, None

        while position < len(ids):
            cancel_token.check()
            chunk = ids[position : position + CHUNK_TOKENS]
            rows, cache = self.step(chunk, cache)
            predicting = rows[:-1] if logits is None else self.stack(logits, rows[:-1])
            targets = chunk[1:] if logits is None else chunk
            first = position + len(chunk) - len(targets)
            known = len(reading.records) + 1
            if targets and first + len(targets) > known:
                reading.records = reading.records[: first - 1]
                reading.records.extend(self.records(predicting, targets))
            logits = rows[-1]
            position += len(chunk)
            reading.checkpoints.append(Checkpoint(position, self.snapshot(cache), logits))
        self.share_storage(reading.checkpoints)
        reading.ids = list(ids)
        return logits

    def _reading(self, key: Optional[str]) -> Reading:
        if key is None:
            return Reading()
        reading = self.readings.pop(key, None) or Reading()
        self.readings[key] = reading
        while len(self.readings) > MAX_READINGS:
            self.readings.popitem(last=False)
        return reading

    def forget(self, key: str) -> None:
        self.readings.pop(key, None)

    def read(self, ids: List[int], key: Optional[str]) -> Tuple[Reading, Any]:
        if not self.prefix_reuse:
            return self._read_whole(ids)
        reading = self._reading(key)
        return reading, self.extend(reading, ids)

    def _read_whole(self, ids: List[int]) -> Tuple[Reading, Any]:
        """One pass over everything, for a model whose state cannot be saved."""
        rows = self.whole(ids)
        reading = Reading(ids=list(ids))
        for start in range(0, len(ids) - 1, CHUNK_TOKENS):
            cancel_token.check()
            targets = ids[start + 1 : start + 1 + CHUNK_TOKENS]
            reading.records.extend(self.records(rows[start : start + len(targets)], targets))
        return reading, rows[-1]

    # ── Operations ───────────────────────────────────────────────────────────

    def token_logprobs(
        self, context: str, text: str, alternatives: int, expect: int, key: Optional[str]
    ) -> dict:
        """How expected each token of `text` is after `context`, and what the
        model expects next."""
        if alternatives > MAX_ALTERNATIVES:
            raise ValueError(f"At most {MAX_ALTERNATIVES} alternatives are kept")
        ids, offsets = self.encode(context + text)
        reading, logits = self.read(ids, key)
        base = len(context)
        tokens = []
        for index in range(1, len(ids)):
            start, end = offsets[index]
            if end <= base:
                continue
            record = reading.records[index - 1]
            tokens.append({
                "start": max(start, base) - base,
                "end": end - base,
                "logprob": record.logprob,
                "alternatives": [
                    {"text": self.token_text(token), "logprob": logprob}
                    for token, logprob in record.alternatives[:alternatives]
                ],
            })
        return {"tokens": tokens, "expected": self._expect(reading, ids, logits, expect)}

    def _expect(self, reading: Reading, ids: List[int], logits: Any, count: int) -> Optional[dict]:
        """The likeliest continuation, up to `count` tokens or the end of a line."""
        if count < 1:
            return None
        chosen: List[int] = []
        total = 0.0
        branch = Reading(
            ids=list(reading.ids),
            records=list(reading.records),
            checkpoints=list(reading.checkpoints),
        )
        stops = {self.anchor, getattr(self.tokenizer, "eos_token_id", None)}
        while len(chosen) < count:
            cancel_token.check()
            token, value = self.likeliest(logits)
            if token in stops or "\n" in self.token_text(token):
                break
            chosen.append(token)
            total += value
            if len(chosen) == count:
                break
            grown = [*ids, *chosen]
            if len(grown) > self.context_length:
                break
            if self.prefix_reuse:
                logits = self.extend(branch, grown)
            else:
                logits = self._read_whole(grown)[1]
        if not chosen:
            return None
        return {"text": self.tokenizer.decode(chosen), "logprob": total, "tokens": len(chosen)}

    def continuations(self, items: List[dict], key: Optional[str]) -> List[List[dict]]:
        """The log-probability of each candidate after its item's context."""
        results: List[List[Optional[dict]]] = [[None] * len(i["candidates"]) for i in items]
        batched: List[Tuple[Tuple[int, int], List[int], int]] = []
        for row, item in enumerate(items):
            context, candidates = item["context"], item["candidates"]
            encoded = []
            for candidate in candidates:
                if not candidate:
                    raise ValueError("A candidate continuation is empty")
                ids, offsets = self.encode(context + candidate)
                first = next(i for i, (_, end) in enumerate(offsets) if end > len(context))
                encoded.append((ids, first))
            shared = min((first for _, first in encoded), default=0)
            if self.prefix_reuse and shared >= SHARED_CONTEXT_TOKENS:
                reading = self._reading(key)
                prefix = encoded[0][0][:shared]
                self.extend(reading, prefix)
                for column, (ids, first) in enumerate(encoded):
                    branch = Reading(
                        ids=list(reading.ids),
                        records=list(reading.records),
                        checkpoints=list(reading.checkpoints),
                    )
                    self.extend(branch, ids)
                    values = [r.logprob for r in branch.records[first - 1 :]]
                    results[row][column] = {"logprob": sum(values), "tokens": len(values)}
            else:
                batched.extend(
                    ((row, column), ids, first) for column, (ids, first) in enumerate(encoded)
                )
        for batch in self._batches([(slot, ids, first) for slot, ids, first in batched]):
            cancel_token.check()
            for ((row, column), _, _), records in zip(batch, self.score(batch)):
                results[row][column] = {
                    "logprob": sum(r.logprob for r in records),
                    "tokens": len(records),
                }
        return results

    def _batches(self, entries: List[tuple]) -> List[List[tuple]]:
        """Entries `(_, ids, ...)` grouped so that no batch exceeds the limit."""
        batches: List[List[tuple]] = []
        longest = 0
        for entry in sorted(entries, key=lambda e: len(e[1])):
            longest = max(longest, len(entry[1]))
            if not batches or (len(batches[-1]) + 1) * longest > BATCH_TOKENS:
                batches.append([])
                longest = len(entry[1])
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


def load_reader(engine: str, model_id: str, device: str, ignore_repo_code: bool) -> Reader:
    """The reader of `engine`. Each backend's library is imported only when it
    is the one asked for: an environment holds what its engine needs."""
    if engine == "transformers":
        from .transformers_reading import load
    elif engine == "mlx":
        from .mlx_reading import load
    else:
        raise ValueError(f"Unknown reader engine {engine!r}")
    return load(model_id, device, ignore_repo_code)
