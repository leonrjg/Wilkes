"""Reading with Hugging Face Transformers, on any device."""

import copy
import os
from typing import Any, List, Optional, Tuple

from .models import NATIVE_PRECISION, watched_download
from .reading import (
    MAX_ALTERNATIVES,
    MEASURED_TOKENS,
    Reader,
    TokenRecord,
    Unsupported,
    cancel_token,
    loaded_revision,
    pick_device,
)


class CacheStates:
    """Saves and restores the state of a Transformers cache.

    Three kinds of layer state exist and they are kept differently. Plain
    key/value tensors only ever grow, so a saved state holds what was added. A sliding window drops what falls out of it,
    so its tensors are kept by reference. Everything else — recurrent and
    convolution states, the count of tokens read — may be overwritten in place
    and has to be copied.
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
    def save(cache: Any, since: int) -> Any:
        shell = copy.copy(cache)
        shell.layers = []
        layers = []
        for layer in cache.layers:
            rest, grown = CacheStates._copy_layer(layer), None
            if CacheStates._grows(layer):
                grown = tuple(
                    held[..., since:, :].clone() for held in (layer.keys, layer.values)
                )
                rest.keys = rest.values = None
            layers.append((rest, grown))
        return shell, layers

    @staticmethod
    def join(earlier: Any, later: Any) -> Any:
        import torch

        shell, layers = later
        return shell, [
            (rest, grown and tuple(
                torch.cat(parts, dim=-2) for parts in zip(before, grown)
            ))
            for (_, before), (rest, grown) in zip(earlier[1], layers)
        ]

    @staticmethod
    def restore(states: List[Any]) -> Any:
        import torch

        cache = copy.copy(states[-1][0])
        cache.layers = []
        for saved in zip(*(layers for _, layers in states)):
            layer = CacheStates._copy_layer(saved[-1][0])
            if saved[-1][1] is not None:
                layer.keys, layer.values = (
                    torch.cat(held, dim=-2) for held in zip(*(grown for _, grown in saved))
                )
            cache.layers.append(layer)
        return cache

    @staticmethod
    def size(value: Any) -> int:
        import torch

        if torch.is_tensor(value):
            return value.numel() * value.element_size()
        if isinstance(value, dict):
            return sum(CacheStates.size(item) for item in value.values())
        if isinstance(value, (list, tuple)):
            return sum(CacheStates.size(item) for item in value)
        return 0

    @staticmethod
    def _grows(layer: Any) -> bool:
        return getattr(layer, "keys", None) is not None and not getattr(layer, "is_sliding", False)

    @staticmethod
    def _copy_layer(layer: Any) -> Any:
        import torch

        def copied(value: Any) -> Any:
            if torch.is_tensor(value):
                return value.clone()
            if isinstance(value, dict):
                return {key: copied(item) for key, item in value.items()}
            if isinstance(value, list):
                return [copied(item) for item in value]
            return value

        duplicate = copy.copy(layer)
        for name, value in vars(layer).items():
            if name not in ("keys", "values"):
                setattr(duplicate, name, copied(value))
        return duplicate


class TransformersReader(Reader):
    def __init__(self, model_id: str, model: Any, tokenizer: Any, device: str, revision: str):
        super().__init__(model_id, tokenizer, device, revision)
        self.model = model
        config = model.config
        self.config = getattr(config, "text_config", None) or config
        self.layers = self._find_layers()
        self.layer_count = len(self.layers)
        self.hidden_size = int(self.config.hidden_size)
        self.context_length = int(self.config.max_position_embeddings)
        self.prefix_reuse = self._supports_prefix_reuse()
        for layer in self.layers:
            # Between layers is as often as a pass can be interrupted.
            layer.register_forward_pre_hook(lambda *_: cancel_token.check())

    def _find_layers(self) -> Any:
        import torch

        count = self.config.num_hidden_layers
        for module in self.model.modules():
            if isinstance(module, torch.nn.ModuleList) and len(module) == count:
                return module
        raise Unsupported(f"Cannot find the {count} layers of '{self.model_id}'")

    def _supports_prefix_reuse(self) -> bool:
        import torch

        with torch.no_grad():
            out = self.model(
                input_ids=torch.tensor([[self.anchor]], device=self.device), use_cache=True
            )
        return CacheStates.supported(getattr(out, "past_key_values", None))

    def precision(self) -> str:
        return str(next(self.model.parameters()).dtype).removeprefix("torch.")

    def resident_bytes(self) -> int:
        return sum(p.numel() * p.element_size() for p in self.model.parameters())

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

    def available_bytes(self) -> int:
        import torch

        if self.device.startswith("cuda"):
            return torch.cuda.mem_get_info()[0]
        if self.device == "mps":
            return max(
                0,
                torch.mps.recommended_max_memory() - torch.mps.driver_allocated_memory(),
            )
        return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") // 2

    def measure_memory(self) -> Tuple[int, int]:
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
        tokens = min(MEASURED_TOKENS, self.context_length)
        self._record([self.anchor] * tokens, 1, [], None, True)
        if self.device == "mps":
            torch.mps.synchronize()
        used = self._allocated() - before
        available = self.available_bytes()
        floor = 2 * self.hidden_size * self.layer_count
        return max(used // tokens, floor), available

    # ── The model ────────────────────────────────────────────────────────────

    def step(self, ids: List[int], cache: Any, keep: int) -> Tuple[Any, Any]:
        import torch

        with torch.no_grad():
            inputs = torch.tensor([ids], device=self.device)
            if not keep:
                out = self.model.base_model(
                    input_ids=inputs, past_key_values=cache, use_cache=True
                )
                return None, out.past_key_values
            out = self.model(
                input_ids=inputs, past_key_values=cache, use_cache=True, logits_to_keep=keep
            )
        return out.logits[0].float(), out.past_key_values

    def step_at(self, ids: List[int], cache: Any, rows: List[int]) -> Tuple[Any, Any]:
        import torch

        if not rows:
            return self.step(ids, cache, 0)
        with torch.no_grad():
            out = self.model(
                input_ids=torch.tensor([ids], device=self.device), past_key_values=cache,
                use_cache=True, logits_to_keep=torch.tensor(rows, device=self.device),
            )
        return out.logits[0].float(), out.past_key_values

    def whole(self, ids: List[int]) -> Any:
        import torch

        with torch.no_grad():
            return self.model(
                input_ids=torch.tensor([ids], device=self.device), use_cache=False
            ).logits[0].float()

    def saved(self, cache: Any, since: int) -> Any:
        return CacheStates.save(cache, since)

    def joined(self, earlier: Any, later: Any) -> Any:
        return CacheStates.join(earlier, later)

    def restored(self, states: List[Any]) -> Any:
        return CacheStates.restore(states)

    def state_bytes(self, state: Any, logits: Any) -> int:
        _, layers = state
        return CacheStates.size(logits) + sum(
            CacheStates.size(grown) + CacheStates.size(list(vars(rest).values()))
            for rest, grown in layers
        )

    def stack(self, rows: List[Any]) -> Any:
        import torch

        return torch.stack(rows)

    def last_row(self, rows: Any) -> Any:
        return rows[-1].clone()

    def chosen(self, logits: Any, targets: List[int]) -> List[float]:
        import torch

        logprobs = torch.log_softmax(logits, dim=-1)
        wanted = torch.tensor(targets, device=logprobs.device)[:, None]
        return logprobs.gather(1, wanted)[:, 0].tolist()

    def records(self, logits: Any, targets: List[int]) -> List[TokenRecord]:
        import torch

        logprobs = torch.log_softmax(logits, dim=-1)
        probs = logprobs.exp()
        entropy = -torch.where(probs > 0, probs * logprobs, torch.zeros_like(logprobs)).sum(dim=-1)
        chosen = logprobs.gather(1, torch.tensor(targets, device=logprobs.device)[:, None])[:, 0]
        values, indices = logprobs.topk(MAX_ALTERNATIVES, dim=-1)
        return [
            TokenRecord(float(value), list(zip(row_ids, row_values)), float(ent))
            for value, row_ids, row_values, ent in zip(
                chosen.tolist(), indices.tolist(), values.tolist(), entropy.tolist()
            )
        ]

    def likeliest(self, rows: Any) -> List[Tuple[int, float]]:
        import torch

        values, tokens = torch.log_softmax(rows.float(), dim=-1).max(dim=-1)
        return list(zip(tokens.tolist(), values.tolist()))

    def score(self, batch: List[Tuple[Any, List[int], int]]) -> List[List[float]]:
        rows = self._forward([ids for _, ids, _ in batch]).logits
        return [
            self.chosen(line[first - 1 : len(ids) - 1].float(), ids[first:])
            for line, (_, ids, first) in zip(rows, batch)
        ]

    def _forward(self, rows: List[List[int]]) -> Any:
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
        with torch.no_grad():
            return self.model(input_ids=ids, attention_mask=mask, use_cache=False)


def load(
    model_id: str, device: str, ignore_repo_code: bool, quantise: Optional[int]
) -> TransformersReader:
    from transformers import AutoModelForCausalLM, AutoTokenizer

    if quantise is not None:
        raise Unsupported("Transformers reads a model at the precision it is stored in")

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
    return TransformersReader(model_id, model, tokenizer, chosen, loaded_revision(model_id))
