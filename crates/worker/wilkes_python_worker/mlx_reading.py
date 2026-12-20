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
    Checkpoint,
    Reader,
    TokenRecord,
    Unsupported,
    cancel_token,
    loaded_revision,
)


#: Freed buffers MLX keeps for reuse. By default it keeps nearly all the memory
#: the machine has, which passes of many lengths fill. This holds what one pass
#: over a chunk needs.
CACHED_BYTES = 1 << 30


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
        self.read([self.anchor] * tokens, None)
        used = mx.get_peak_memory() - before
        mx.clear_cache()
        limit = mx.device_info()["max_recommended_working_set_size"]
        floor = 2 * self.hidden_size * self.layer_count
        return max(used // tokens, floor), max(0, limit - mx.get_active_memory())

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

    def snapshot(self, cache: Any) -> Any:
        """The caches as they are now. Their arrays are replaced when they grow,
        never written to, so a copy need only hold the same ones; the lists that
        hold a layer's several states are written to, and are copied."""
        taken = []
        for layer in cache:
            duplicate = copy.copy(layer)
            for name, value in vars(layer).items():
                if isinstance(value, list):
                    setattr(duplicate, name, list(value))
            taken.append(duplicate)
        return taken

    def share_storage(self, checkpoints: List[Checkpoint]) -> None:
        from mlx_lm.models.cache import KVCache

        if not checkpoints:
            return
        for checkpoint in checkpoints[:-1]:
            for layer, longest in zip(checkpoint.cache, checkpoints[-1].cache):
                # It reads up to its own offset and writes from there.
                if type(layer) is KVCache and type(longest) is KVCache:
                    layer.keys, layer.values = longest.keys, longest.values

    def stack(self, first: Any, rest: Any) -> Any:
        import mlx.core as mx

        return mx.concatenate([first[None], rest])

    def last_row(self, rows: Any) -> Any:
        import mlx.core as mx

        row = mx.contiguous(rows[-1])
        mx.eval(row)
        return row

    def chosen(self, logits: Any, targets: List[int]) -> List[float]:
        import mlx.core as mx

        picked = mx.take_along_axis(logits, mx.array(targets)[:, None], axis=-1)[:, 0]
        return (picked - mx.logsumexp(logits, axis=-1)).tolist()

    def records(self, logits: Any, targets: List[int]) -> List[TokenRecord]:
        import mlx.core as mx

        logprobs = logits - mx.logsumexp(logits, axis=-1, keepdims=True)
        chosen = mx.take_along_axis(logprobs, mx.array(targets)[:, None], axis=-1)[:, 0]
        best = mx.argpartition(-logprobs, MAX_ALTERNATIVES, axis=-1)[:, :MAX_ALTERNATIVES]
        values = mx.take_along_axis(logprobs, best, axis=-1)
        mx.eval(chosen, best, values)
        return [
            TokenRecord(value, sorted(zip(ids, row), key=lambda pair: -pair[1]))
            for value, ids, row in zip(chosen.tolist(), best.tolist(), values.tolist())
        ]

    def likeliest(self, logits: Any) -> Tuple[int, float]:
        import mlx.core as mx

        logprobs = logits - mx.logsumexp(logits)
        token = int(mx.argmax(logprobs))
        return token, float(logprobs[token])

    def span_states(self, items: List[dict], layers: List[int], visit: Any) -> None:
        import mlx.core as mx
        import numpy as np
        import torch

        for layer in layers:
            if not 0 <= layer < self.layer_count:
                raise ValueError(f"'{self.model_id}' has no layer {layer}")
        kept: Dict[int, Any] = {}
        originals = {layer: self.layers[layer] for layer in layers}
        try:
            for layer, original in originals.items():
                self.layers[layer] = Tap(original, kept, layer)
            for row, item in enumerate(items):
                ids, offsets = self.encode(item["text"])
                parts: Dict[int, List[Any]] = {layer: [] for layer in layers}
                cache = self._new_cache()
                for start in range(0, len(ids), CHUNK_TOKENS):
                    cancel_token.check()
                    self.model(mx.array([ids[start : start + CHUNK_TOKENS]]), cache=cache)
                    found = [kept[layer][0].astype(mx.float32) for layer in layers]
                    # The logits are never evaluated, so they cost nothing.
                    mx.eval(found, [c.state for c in cache])
                    for layer, states in zip(layers, found):
                        parts[layer].append(np.array(states))
                visit(row, offsets, {
                    layer: torch.from_numpy(np.concatenate(parts[layer])).to(self.device)
                    for layer in layers
                })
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

    # Beside the model, where there is room; the readouts' own arithmetic is
    # small either way.
    beside = "mps" if torch.backends.mps.is_available() else "cpu"
    # The wrapper adds streaming this does not use, and hides the offsets.
    plain = getattr(tokenizer, "_tokenizer", tokenizer)
    return MlxReader(model_id, model, plain, config, beside, loaded_revision(model_id))
