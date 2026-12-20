"""A causal language model asked to read text, not write it.

Every operation is a forward pass (attribution adds a backward one) over a text
the host supplies. Offsets in and out are Unicode code points into that text,
which is what a Python string index is.
"""

import copy
import hashlib
import logging
import os
import threading
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .models import NATIVE_PRECISION, watched_download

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


class CacheSnapshots:
    """Saves and restores the state of a Transformers cache.

    Three kinds of layer state exist and they are kept differently. Plain
    key/value tensors only ever grow, by concatenation into a new tensor, so a
    saved point is a slice of them. A sliding window drops what falls out of it,
    so its tensors are kept by reference. Recurrent and convolution states are
    overwritten in place and have to be copied.
    """

    @staticmethod
    def supported(cache: Any) -> bool:
        layers = getattr(cache, "layers", None)
        if not layers:
            return False
        return all(
            hasattr(layer, "keys") or hasattr(layer, "recurrent_states")
            for layer in layers
        )

    @staticmethod
    def take(cache: Any) -> Any:
        saved = copy.copy(cache)
        saved.layers = [CacheSnapshots._copy_layer(layer) for layer in cache.layers]
        return saved

    @staticmethod
    def _copy_layer(layer: Any) -> Any:
        import torch

        duplicate = copy.copy(layer)
        for name, value in vars(layer).items():
            if isinstance(value, dict):
                setattr(duplicate, name, {
                    key: item.clone() if torch.is_tensor(item) else item
                    for key, item in value.items()
                })
        return duplicate

    @staticmethod
    def share_storage(checkpoints: List[Checkpoint]) -> None:
        """Re-point plain key/value tensors at slices of the longest reading.

        Without this each checkpoint would hold a full copy of everything up to
        it, which is quadratic in the length of the text.
        """
        if not checkpoints:
            return
        longest = checkpoints[-1].cache.layers
        for checkpoint in checkpoints[:-1]:
            for layer, source in zip(checkpoint.cache.layers, longest):
                if getattr(layer, "is_sliding", False):
                    continue
                keys = getattr(layer, "keys", None)
                if keys is None or getattr(source, "keys", None) is None:
                    continue
                length = keys.shape[-2]
                layer.keys = source.keys[..., :length, :]
                layer.values = source.values[..., :length, :]


class Reader:
    """One loaded causal language model and the readings it can extend."""

    def __init__(self, model_id: str, model: Any, tokenizer: Any, device: str, revision: str):
        self.model_id = model_id
        self.model = model
        self.tokenizer = tokenizer
        self.device = device
        self.revision = revision
        self.readings: "OrderedDict[str, Reading]" = OrderedDict()

        config = model.config
        self.config = getattr(config, "text_config", None) or config
        self.layers = self._find_layers()
        self.anchor = self._anchor_token()
        self.attention_layers = self._attention_layers()
        self.prefix_reuse = self._supports_prefix_reuse()
        for layer in self.layers:
            # Between layers is as often as a pass can be interrupted.
            layer.register_forward_pre_hook(lambda *_: cancel_token.check())

    # ── What the model is ────────────────────────────────────────────────────

    def _find_layers(self) -> Any:
        import torch

        count = self.config.num_hidden_layers
        for module in self.model.modules():
            if isinstance(module, torch.nn.ModuleList) and len(module) == count:
                return module
        raise Unsupported(f"Cannot find the {count} layers of '{self.model_id}'")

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

    def _attention_layers(self) -> List[int]:
        kinds = getattr(self.config, "layer_types", None)
        indices = range(len(self.layers))
        if kinds:
            return [i for i in indices if kinds[i] in ("full_attention", "sliding_attention")]
        return [i for i in indices if hasattr(self.layers[i], "self_attn")]

    def _supports_prefix_reuse(self) -> bool:
        import torch

        with torch.no_grad():
            out = self.model(
                input_ids=torch.tensor([[self.anchor]], device=self.device), use_cache=True
            )
        return CacheSnapshots.supported(getattr(out, "past_key_values", None))

    @property
    def context_length(self) -> int:
        return int(self.config.max_position_embeddings)

    def capability(self) -> dict:
        operations = ["token_logprobs", "continuations", "hidden_states", "attribution"]
        if self.attention_layers:
            operations.append("attention")
        if self.prefix_reuse:
            operations.append("prefix_reuse")
        per_token, available = self.measure_memory()
        return {
            "operations": operations,
            "layers": len(self.layers),
            "attention_layers": self.attention_layers,
            "hidden_size": int(self.config.hidden_size),
            "context_length": self.context_length,
            "precision": str(next(self.model.parameters()).dtype).removeprefix("torch."),
            "revision": self.revision,
            "tokenizer": type(self.tokenizer).__name__,
            "device": self.device,
            "bytes_per_token": per_token,
            "available_bytes": available,
        }

    # ── Memory ───────────────────────────────────────────────────────────────

    def _allocated(self) -> int:
        import torch

        if self.device.startswith("cuda"):
            return torch.cuda.max_memory_allocated()
        if self.device == "mps":
            return torch.mps.driver_allocated_memory()
        import resource
        import sys

        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return peak if sys.platform == "darwin" else peak * 1024

    def _available(self) -> int:
        import torch

        if self.device.startswith("cuda"):
            return torch.cuda.mem_get_info()[0]
        if self.device == "mps":
            return max(
                0,
                torch.mps.recommended_max_memory() - torch.mps.driver_allocated_memory(),
            )
        return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") // 2

    def measure_memory(self, tokens: int = 1024) -> Tuple[int, int]:
        """Bytes one more token of context costs, and the bytes there are.

        Attention is what grows fastest with length, so the pass measured is
        one that keeps its weights where the model has any.
        """
        import torch

        if self.device.startswith("cuda"):
            torch.cuda.reset_peak_memory_stats()
        elif self.device == "mps":
            torch.mps.synchronize()
            torch.mps.empty_cache()
        before = self._allocated()
        tokens = min(tokens, self.context_length)
        self.read([self.anchor] * tokens, None)
        if self.device == "mps":
            torch.mps.synchronize()
        used = self._allocated() - before
        available = self._available()
        floor = 2 * int(self.config.hidden_size) * len(self.layers)
        return max(used // tokens, floor), available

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

    def _extend(self, reading: Reading, ids: List[int]) -> Any:
        """Bring `reading` to `ids`, reusing what they share. Returns the logits
        that follow the last token."""
        import torch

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
            position, cache, logits = last.length, CacheSnapshots.take(last.cache), last.last_logits
        else:
            position, cache, logits = 0, None, None

        while position < len(ids):
            cancel_token.check()
            chunk = ids[position : position + CHUNK_TOKENS]
            with torch.no_grad():
                out = self.model(
                    input_ids=torch.tensor([chunk], device=self.device),
                    past_key_values=cache,
                    use_cache=True,
                )
            rows = out.logits[0].float()
            predicting = rows[:-1] if logits is None else torch.cat([logits[None], rows[:-1]])
            targets = chunk[1:] if logits is None else chunk
            first = position + len(chunk) - len(targets)
            known = len(reading.records) + 1
            if targets and first + len(targets) > known:
                reading.records = reading.records[: first - 1]
                reading.records.extend(self._records(predicting, targets))
            logits = rows[-1]
            position += len(chunk)
            cache = getattr(out, "past_key_values", None)
            if cache is not None and CacheSnapshots.supported(cache):
                reading.checkpoints.append(
                    Checkpoint(position, CacheSnapshots.take(cache), logits)
                )
        CacheSnapshots.share_storage(reading.checkpoints)
        reading.ids = list(ids)
        return logits

    def _records(self, logits: Any, targets: List[int]) -> List[TokenRecord]:
        import torch

        logprobs = torch.log_softmax(logits, dim=-1)
        chosen = logprobs.gather(1, torch.tensor(targets, device=logprobs.device)[:, None])[:, 0]
        values, indices = logprobs.topk(MAX_ALTERNATIVES, dim=-1)
        return [
            TokenRecord(float(value), list(zip(row_ids, row_values)))
            for value, row_ids, row_values in zip(
                chosen.tolist(), indices.tolist(), values.tolist()
            )
        ]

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
        return reading, self._extend(reading, ids)

    def _read_whole(self, ids: List[int]) -> Tuple[Reading, Any]:
        """One pass over everything, for a model whose state cannot be saved."""
        import torch

        with torch.no_grad():
            rows = self.model(
                input_ids=torch.tensor([ids], device=self.device), use_cache=False
            ).logits[0]
        reading = Reading(ids=list(ids))
        for start in range(0, len(ids) - 1, CHUNK_TOKENS):
            cancel_token.check()
            targets = ids[start + 1 : start + 1 + CHUNK_TOKENS]
            reading.records.extend(
                self._records(rows[start : start + len(targets)].float(), targets)
            )
        return reading, rows[-1].float()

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
        import torch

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
            logprobs = torch.log_softmax(logits.float(), dim=-1)
            value, token = logprobs.max(dim=-1)
            token = int(token)
            if token in stops or "\n" in self.token_text(token):
                break
            chosen.append(token)
            total += float(value)
            if len(chosen) == count:
                break
            grown = [*ids, *chosen]
            if len(grown) > self.context_length:
                break
            if self.prefix_reuse:
                logits = self._extend(branch, grown)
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
                self._extend(reading, prefix)
                for column, (ids, first) in enumerate(encoded):
                    branch = Reading(
                        ids=list(reading.ids),
                        records=list(reading.records),
                        checkpoints=list(reading.checkpoints),
                    )
                    self._extend(branch, ids)
                    values = [r.logprob for r in branch.records[first - 1 :]]
                    results[row][column] = {"logprob": sum(values), "tokens": len(values)}
            else:
                batched.extend(
                    ((row, column), ids, first) for column, (ids, first) in enumerate(encoded)
                )
        for batch in self._batches([(slot, ids, first) for slot, ids, first in batched]):
            rows = self._forward([ids for _, ids, _ in batch]).logits
            for line, ((row, column), ids, first) in zip(rows, batch):
                records = self._records(line[first - 1 : len(ids) - 1].float(), ids[first:])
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

    def _forward(self, rows: List[List[int]], logits: bool = True) -> Any:
        """One pass over right-padded rows: padding after a token is invisible
        to it in a causal model."""
        import torch

        cancel_token.check()
        width = max(len(row) for row in rows)
        ids = torch.full((len(rows), width), self.anchor, device=self.device)
        mask = torch.zeros((len(rows), width), dtype=torch.long, device=self.device)
        for index, row in enumerate(rows):
            ids[index, : len(row)] = torch.tensor(row, device=self.device)
            mask[index, : len(row)] = 1
        network = self.model if logits else self.model.base_model
        with torch.no_grad():
            return network(input_ids=ids, attention_mask=mask, use_cache=False)

    def span_states(self, items: List[dict], layers: List[int], visit: Any) -> None:
        """Run `visit(row, offsets, {layer: states})` for every item, where
        `states` holds one float row per token of the item, anchor included."""
        for layer in layers:
            if not 0 <= layer < len(self.layers):
                raise ValueError(f"'{self.model_id}' has no layer {layer}")
        captured: Dict[int, Any] = {}

        def capture(layer: int):
            def hook(_module: Any, _inputs: Any, output: Any) -> None:
                captured[layer] = (output[0] if isinstance(output, tuple) else output).detach()
            return hook

        entries = []
        for row, item in enumerate(items):
            ids, offsets = self.encode(item["text"])
            entries.append((row, ids, offsets))
        handles = [self.layers[i].register_forward_hook(capture(i)) for i in layers]
        try:
            for batch in self._batches(entries):
                self._forward([ids for _, ids, _ in batch], logits=False)
                for line, (row, ids, offsets) in enumerate(batch):
                    visit(row, offsets, {
                        layer: captured[layer][line, : len(ids)].float() for layer in layers
                    })
                captured.clear()
        finally:
            for handle in handles:
                handle.remove()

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

    def attention(
        self, text: str, queries: List[Span], keys: List[Span], layers: Optional[List[int]]
    ) -> List[List[float]]:
        """How much each query span attends to each key span.

        The weight a query's tokens put on a key's tokens, averaged over heads,
        layers and the query's tokens. What goes to the anchor is left out and
        the rest sums to one, because a model parks most of its attention there.
        "Full" and "sliding" layers only: a linear one has no such weights.
        """
        import torch

        wanted = self.attention_layers if layers is None else layers
        missing = [layer for layer in wanted if layer not in self.attention_layers]
        if missing or not wanted:
            raise Unsupported(f"'{self.model_id}' exposes no attention at layers {missing}")
        ids, offsets = self.encode(text)
        query_rows = [span_tokens(offsets, span) for span in queries]
        key_columns = [span_tokens(offsets, span) for span in keys]
        total = torch.zeros(len(queries), len(keys), dtype=torch.float32)

        def hook(_module: Any, _inputs: Any, output: Any) -> Any:
            weights = output[1]
            if weights is None:
                raise Unsupported(f"'{self.model_id}' does not return attention weights")
            mean = weights[0].float().mean(dim=0)
            mean[:, 0] = 0
            mean = mean / mean.sum(dim=-1, keepdim=True).clamp_min(1e-9)
            for q, rows in enumerate(query_rows):
                weight = mean[rows].mean(dim=0)
                for k, columns in enumerate(key_columns):
                    total[q, k] += float(weight[columns].sum())
            # Dropped here, layer by layer: kept, they are layers × heads × length².
            return (output[0], None, *output[2:])

        before = self.config._attn_implementation
        self.model.set_attn_implementation("eager")
        handles = [self.layers[i].self_attn.register_forward_hook(hook) for i in wanted]
        try:
            self._forward([ids], logits=False)
        finally:
            for handle in handles:
                handle.remove()
            self.model.set_attn_implementation(before)
        return (total / len(wanted)).tolist()

    def attribution(self, text: str, target: Span, sources: List[Span]) -> List[float]:
        """What each source adds to the log-probability of `target`: the
        gradient at its token embeddings times the embeddings."""
        import torch

        ids, offsets = self.encode(text)
        tokens = [i for i in span_tokens(offsets, target) if i > 0]
        end = max(tokens) + 1
        ids, offsets = ids[:end], offsets[:end]
        embeddings = self.model.get_input_embeddings()(
            torch.tensor([ids], device=self.device)
        ).detach()
        embeddings.requires_grad_(True)
        with torch.enable_grad():
            out = self.model(inputs_embeds=embeddings, use_cache=False)
            first = min(tokens)
            rows = torch.log_softmax(out.logits[0, first - 1 : end - 1].float(), dim=-1)
            chosen = torch.tensor(ids[first:end], device=self.device)
            score = rows.gather(1, chosen[:, None]).sum()
            cancel_token.check()
            gradient = torch.autograd.grad(score, embeddings)[0]
        contribution = (gradient[0].float() * embeddings.detach()[0].float()).sum(dim=-1)
        return [
            float(contribution[overlapping(offsets, span)].sum())
            for span in sources
        ]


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


def load_reader(model_id: str, device: str, ignore_repo_code: bool) -> Reader:
    from transformers import AutoModelForCausalLM, AutoTokenizer

    chosen = pick_device(device)
    with watched_download(model_id):
        tokenizer = AutoTokenizer.from_pretrained(
            model_id, trust_remote_code=not ignore_repo_code
        )
        model = AutoModelForCausalLM.from_pretrained(
            model_id, trust_remote_code=not ignore_repo_code, **NATIVE_PRECISION
        )
    model.to(chosen).eval()
    for parameter in model.parameters():
        parameter.requires_grad_(False)
    return Reader(model_id, model, tokenizer, chosen, loaded_revision(model_id))
