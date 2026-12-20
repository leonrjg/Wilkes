"""Reading with MLX: quantised models on Apple silicon.

The arrays are lazy, so nothing runs until it is asked for, and what a cancel
can interrupt is the gap between two chunks rather than between two layers.
Attention and input attribution are not offered: the layers do not return
their weights, and nobody has measured the rest on this engine.
"""

import copy
from typing import Any, Dict, List, Tuple

from .models import watched_download
from .reading import (
    CHUNK_TOKENS,
    MAX_ALTERNATIVES,
    MEASURED_TOKENS,
    QUIET_CHUNK_TOKENS,
    Reader,
    TokenRecord,
    Unsupported,
    cancel_token,
    loaded_revision,
    span_tokens,
)


#: Freed buffers MLX keeps for reuse. By default it keeps nearly all the memory
#: the machine has, which passes of many lengths fill. This holds what one pass
#: over a chunk needs.
CACHED_BYTES = 1 << 30


def apart(value: Any) -> Any:
    """`value` with arrays of its own. An assignment into part of an array
    changes it for everyone who holds the same one, and the caches do that."""
    import mlx.core as mx

    if isinstance(value, mx.array):
        return mx.array(value)
    if isinstance(value, (list, tuple)):
        return type(value)(apart(item) for item in value)
    if isinstance(value, dict):
        return {key: apart(item) for key, item in value.items()}
    if hasattr(value, "make_mask") or hasattr(value, "caches"):
        duplicate = copy.copy(value)
        for name, held in vars(value).items():
            setattr(duplicate, name, apart(held))
        return duplicate
    return value


class Tap:
    """A layer that also keeps what it returned.

    Put in a layer's place for the length of a pass, so that the model's own
    forward — its masks, its mix of layer kinds — is what runs.
    """

    def __init__(self, layer: Any, kept: Dict[int, Any], index: int):
        self._layer, self._kept, self._index = layer, kept, index

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        output = self._layer(*args, **kwargs)
        self._kept[self._index] = output[0] if isinstance(output, tuple) else output
        return output

    def __getattr__(self, name: str) -> Any:
        return getattr(self._layer, name)


class MlxReader(Reader):
    shared_context_tokens = 0

    side_by_side_tokens = 12_288

    def __init__(
        self, model_id: str, model: Any, tokenizer: Any, config: dict, device: str, revision: str
    ):
        super().__init__(model_id, tokenizer, device, revision)
        from mlx_lm.models.cache import make_prompt_cache

        self.model = model
        self.config = config.get("text_config") or config
        self.layers = self._walked_layers(int(self.config["num_hidden_layers"]))
        self.layer_count = len(self.layers)
        self.hidden_size = int(self.config["hidden_size"])
        self.context_length = int(self.config["max_position_embeddings"])
        self._new_cache = lambda: make_prompt_cache(model)
        if not all(hasattr(type(layer), "merge") for layer in self._new_cache()):
            self.side_by_side_tokens = 0
        quantised = config.get("quantization") or config.get("quantization_config")
        self._bits = quantised.get("bits") if quantised else None

    def _walked_layers(self, count: int) -> List[Any]:
        """The list the model's forward goes through. `model.layers` may be a
        slice made for the asking, and a layer replaced there is replaced
        nowhere."""
        for module in self.model.modules():
            layers = module.get("layers")
            if isinstance(layers, list) and len(layers) == count:
                return layers
        raise Unsupported(f"Cannot find the {count} layers of '{self.model_id}'")

    def precision(self) -> str:
        if self._bits:
            return f"{self._bits}-bit"
        from mlx.utils import tree_flatten

        return str(tree_flatten(self.model.parameters())[0][1].dtype).removeprefix("mlx.core.")

    def resident_bytes(self) -> int:
        from mlx.utils import tree_flatten

        return sum(array.nbytes for _, array in tree_flatten(self.model.parameters()))

    def measure_memory(self) -> Tuple[int, int]:
        import mlx.core as mx

        mx.clear_cache()
        before = mx.get_active_memory()
        mx.reset_peak_memory()
        tokens = min(MEASURED_TOKENS, self.context_length)
        self._record([self.anchor] * tokens, 1, [], None, True)
        used = mx.get_peak_memory() - before
        mx.clear_cache()
        floor = 2 * self.hidden_size * self.layer_count
        return max(used // tokens, floor), self.available_bytes()

    def available_bytes(self) -> int:
        import mlx.core as mx

        limit = mx.device_info()["max_recommended_working_set_size"]
        return max(0, limit - mx.get_active_memory())

    # ── The model ────────────────────────────────────────────────────────────

    def step(self, ids: List[int], cache: Any, logits: bool) -> Tuple[Any, Any]:
        import mlx.core as mx

        cache = self._new_cache() if cache is None else cache
        rows = self.model(mx.array([ids]), cache=cache)
        if not logits:
            # Never evaluated, they cost nothing.
            mx.eval([c.state for c in cache])
            return None, cache
        rows = rows[0].astype(mx.float32)
        mx.eval(rows, [c.state for c in cache])
        return rows, cache

    def whole(self, ids: List[int]) -> Any:
        import mlx.core as mx

        cache, rows = None, []
        for start in range(0, len(ids), CHUNK_TOKENS):
            cancel_token.check()
            part, cache = self.step(ids[start : start + CHUNK_TOKENS], cache, True)
            rows.append(part)
        return mx.concatenate(rows)

    # A saved state holds, for each layer, what its tokens added to the keys and
    # values, or a copy of the layer's cache where it keeps anything else.

    def saved(self, cache: Any, since: int) -> Any:
        import mlx.core as mx
        from mlx_lm.models.cache import KVCache

        state = [
            tuple(mx.contiguous(held[..., since : layer.offset, :])
                  for held in (layer.keys, layer.values))
            if type(layer) is KVCache else apart(layer)
            for layer in cache
        ]
        mx.eval([layer for layer in state if isinstance(layer, tuple)])
        return state

    def joined(self, earlier: Any, later: Any) -> Any:
        import mlx.core as mx

        state = [
            tuple(mx.concatenate(parts, axis=2) for parts in zip(before, after))
            if isinstance(after, tuple) else after
            for before, after in zip(earlier, later)
        ]
        mx.eval([layer for layer in state if isinstance(layer, tuple)])
        return state

    def restored(self, states: List[Any]) -> Any:
        import mlx.core as mx
        from mlx_lm.models.cache import KVCache

        cache = []
        for layers in zip(*states):
            if isinstance(layers[-1], tuple):
                layer = KVCache()
                layer.keys, layer.values = (mx.concatenate(held, axis=2) for held in zip(*layers))
                layer.offset = layer.keys.shape[2]
            else:
                layer = apart(layers[-1])
            cache.append(layer)
        return cache

    def state_bytes(self, state: Any, logits: Any) -> int:
        import mlx.core as mx
        from mlx.utils import tree_flatten

        held = [layer if isinstance(layer, tuple) else layer.state for layer in state]
        return sum(
            array.nbytes for _, array in tree_flatten([held, logits])
            if isinstance(array, mx.array)
        )

    def side_by_side(self, caches: List[Any]) -> Any:
        if len(caches) == 1:
            return caches[0]
        return [type(layers[0]).merge(list(layers)) for layers in zip(*caches)]

    def step_each(self, tokens: List[int], cache: Any) -> Tuple[Any, Any]:
        import mlx.core as mx

        rows = self.model(mx.array(tokens)[:, None], cache=cache)[:, -1].astype(mx.float32)
        mx.eval(rows, [c.state for c in cache])
        return rows, cache

    def stack(self, rows: List[Any]) -> Any:
        import mlx.core as mx

        return mx.stack(rows)

    def last_row(self, rows: Any) -> Any:
        import mlx.core as mx

        row = mx.contiguous(rows[-1])
        mx.eval(row)
        return row

    def chosen(self, logits: Any, targets: List[int]) -> List[float]:
        return self._chosen(logits, targets).tolist()

    @staticmethod
    def _chosen(logits: Any, targets: List[int]) -> Any:
        import mlx.core as mx

        picked = mx.take_along_axis(logits, mx.array(targets)[:, None], axis=-1)[:, 0]
        return picked - mx.logsumexp(logits, axis=-1)

    def share_context(self, encoded, shared, cuts, count):
        if not super().share_context(encoded, shared, cuts, count):
            return False
        # Preserve draft checkpoints and avoid duplicating long shared prompts
        # for multi-token answers. Single-token choices share a predictor below.
        return (count == 1 or (cuts and cuts[-1] >= CHUNK_TOKENS)
                or (shared >= CHUNK_TOKENS and len(encoded) > 1
                    and any(len(ids) > shared + 1 for ids, _ in encoded))
                or self.checkpoints.nearest(encoded[0][0], shared).length > 0)

    def score(self, batch: List[Tuple[Any, List[int], int]]) -> List[List[float]]:
        """Right padding cannot affect earlier predictions. Each unique input
        row runs once, even when several answers use its last distribution."""
        import mlx.core as mx

        results = [[] for _ in batch]
        groups = {}
        for index, (_, ids, first) in enumerate(batch):
            groups.setdefault(tuple(ids[:-1]), []).append((index, first, ids))
        # Bound padding and batch size, then bound logits per cancellable step.
        entries = [(answers, ids) for ids, answers in groups.items()]
        limit = CHUNK_TOKENS if len(groups) > CHUNK_TOKENS else QUIET_CHUNK_TOKENS
        for rows in self._batches(entries, limit):
            width = max(len(ids) for _, ids in rows)
            step = CHUNK_TOKENS // len(rows)
            padded = mx.array([ids + (self.anchor,) * (width - len(ids)) for _, ids in rows])
            cache = self._new_cache()
            for start in range(0, width, step):
                cancel_token.check()
                end = min(start + step, width)
                logits = self.model(padded[:, start:end], cache=cache)
                values, places = [], []
                for line, (answers, _) in enumerate(rows):
                    for index, first, ids in answers:
                        left, right = max(first, start + 1), min(len(ids), end + 1)
                        if left >= right:
                            continue
                        part = logits[line, left - start - 1:right - start - 1].astype(mx.float32)
                        values.append(self._chosen(part, ids[left:right]))
                        places.append(index)
                mx.eval(values, [c.state for c in cache])
                for index, value in zip(places, values, strict=True):
                    results[index].extend(value.tolist())
        return results

    def records(self, logits: Any, targets: List[int]) -> List[TokenRecord]:
        import mlx.core as mx

        logprobs = logits - mx.logsumexp(logits, axis=-1, keepdims=True)
        probs = mx.exp(logprobs)
        entropy = -mx.sum(mx.where(probs > 0, probs * logprobs, 0.0), axis=-1)
        chosen = mx.take_along_axis(logprobs, mx.array(targets)[:, None], axis=-1)[:, 0]
        best = mx.argpartition(-logprobs, MAX_ALTERNATIVES, axis=-1)[:, :MAX_ALTERNATIVES]
        values = mx.take_along_axis(logprobs, best, axis=-1)
        mx.eval(chosen, best, values, entropy)
        return [
            TokenRecord(value, sorted(zip(ids, row), key=lambda pair: -pair[1]), float(ent))
            for value, ids, row, ent in zip(
                chosen.tolist(), best.tolist(), values.tolist(), entropy.tolist()
            )
        ]

    def likeliest(self, rows: Any) -> List[Tuple[int, float]]:
        import mlx.core as mx

        tokens = mx.argmax(rows, axis=-1)
        values = mx.take_along_axis(rows, tokens[:, None], axis=-1)[:, 0]
        values = values - mx.logsumexp(rows, axis=-1)
        mx.eval(tokens, values)
        return list(zip(tokens.tolist(), values.tolist()))

    def measure_probes(self, items: List[dict], probes: List[dict]) -> list:
        """Pool and project on Metal. Only final scalar scores leave MLX."""
        import mlx.core as mx

        layers = sorted({p["layer"] for p in probes})
        weights = [mx.array(p["weights"], dtype=mx.float32) for p in probes]
        results = [None] * len(items)

        def project(batch, whole):
            values, places = [], []
            for line, (row, _, offsets) in enumerate(batch):
                spans = [mx.array(span_tokens(offsets, s)) for s in items[row]["spans"]]
                if not spans:
                    results[row] = []
                    continue
                means = {layer: mx.stack([whole[layer][line, tokens].mean(axis=0)
                                          for tokens in spans]) for layer in layers}
                values.append(mx.stack([means[p["layer"]] @ w
                                        for p, w in zip(probes, weights)], axis=1))
                places.append(row)
            mx.eval(values)
            for row, scores in zip(places, values, strict=True):
                results[row] = [[score + p["bias"] for score, p in zip(line, probes)]
                                for line in scores.tolist()]

        self._state_batches(items, layers, project)
        return results

    def span_states(self, items: List[dict], layers: List[int], visit: Any) -> None:
        import numpy as np
        import torch

        def export(batch, whole):
            arrays = {layer: np.array(states) for layer, states in whole.items()}
            for line, (row, ids, offsets) in enumerate(batch):
                visit(row, offsets, {
                    layer: torch.from_numpy(arrays[layer][line, :len(ids)]).to(self.device)
                    for layer in layers
                })

        self._state_batches(items, layers, export)

    def _state_batches(self, items: List[dict], layers: List[int], visit: Any) -> None:
        import mlx.core as mx

        for layer in layers:
            if not 0 <= layer < self.layer_count:
                raise ValueError(f"'{self.model_id}' has no layer {layer}")
        kept: Dict[int, Any] = {}
        originals = {layer: self.layers[layer] for layer in layers}
        try:
            for layer, original in originals.items():
                self.layers[layer] = Tap(original, kept, layer)
            entries = []
            for row, item in enumerate(items):
                cancel_token.check()
                entries.append((row, *self.encode(item["text"])))
            # No more at once than a cancel can wait for.
            for batch in self._batches(entries, QUIET_CHUNK_TOKENS):
                width = max(len(ids) for _, ids, _ in batch)
                # What follows a token is invisible to it, padding too.
                padded = mx.array([
                    ids + [self.anchor] * (width - len(ids)) for _, ids, _ in batch
                ])
                parts: Dict[int, List[Any]] = {layer: [] for layer in layers}
                cache = self._new_cache()
                for start in range(0, width, QUIET_CHUNK_TOKENS):
                    cancel_token.check()
                    self.model(padded[:, start : start + QUIET_CHUNK_TOKENS], cache=cache)
                    found = [kept[layer].astype(mx.float32) for layer in layers]
                    # What lies past the last of `layers` is never evaluated, so
                    # neither it nor the logits cost anything.
                    mx.eval(found, [c.state for c in cache[: max(layers) + 1]])
                    for layer, states in zip(layers, found):
                        parts[layer].append(states)
                cancel_token.check()
                visit(batch, {layer: mx.concatenate(parts[layer], axis=1) for layer in layers})
        finally:
            for layer, original in originals.items():
                self.layers[layer] = original


def load(model_id: str, device: str, ignore_repo_code: bool) -> MlxReader:
    import mlx.core as mx
    from mlx_lm import load as load_model

    if device not in ("auto", "metal"):
        raise Unsupported(f"MLX runs on Apple's GPU, not on '{device}'")
    mx.set_cache_limit(CACHED_BYTES)
    with watched_download(model_id):
        model, tokenizer, config = load_model(
            model_id,
            return_config=True,
            trust_remote_code=not ignore_repo_code,
            tokenizer_config={"trust_remote_code": not ignore_repo_code},
        )
    import torch

    # Dictionary encoders and fitting still consume Torch tensors.
    beside = "mps" if torch.backends.mps.is_available() else "cpu"
    # The wrapper adds streaming this does not use, and hides the offsets.
    plain = getattr(tokenizer, "_tokenizer", tokenizer)
    return MlxReader(model_id, model, plain, config, beside, loaded_revision(model_id))
