"""Sparse autoencoders that decompose a reader's hidden states into features.

The catalogue is the host's: a request names the repository, the file of each
layer and how many features fire at once. This module only knows how to read
the tensors and apply them.
"""

import logging
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Dict, List, Tuple

from .models import watched_download

logger = logging.getLogger(__name__)

#: Encoders kept on the device. Each is width × hidden-size floats.
MAX_LOADED = 2

#: Token states encoded at once: the dense activations are this × width.
ENCODE_ROWS = 512

#: The layout Qwen-Scope publishes: `W_enc` (width, hidden), `W_dec` (hidden,
#: width), `b_enc`, `b_dec`; the encoder does not subtract `b_dec`.
QWEN_TOPK = "qwen_topk"


@dataclass
class Layer:
    encoder: Any
    encoder_bias: Any
    top_k: int

    def encode(self, states: Any) -> Any:
        """Dense activations, all but the `top_k` strongest of each row zero."""
        import torch

        dense = states.to(self.encoder.dtype) @ self.encoder.T + self.encoder_bias
        values, indices = dense.topk(self.top_k, dim=-1)
        return torch.zeros_like(dense).scatter_(-1, indices, values)


_loaded: "OrderedDict[Tuple[str, str, str], Layer]" = OrderedDict()


def _path(dictionary: dict, layer: int) -> str:
    from huggingface_hub import hf_hub_download

    return hf_hub_download(dictionary["repository"], _file(dictionary, layer),
                           local_files_only=True)


def _file(dictionary: dict, layer: int) -> str:
    return dictionary["files"][str(layer)]


def _tensors(dictionary: dict, layer: int) -> Dict[str, Any]:
    import torch

    if dictionary["layout"] != QWEN_TOPK:
        raise ValueError(f"Unknown dictionary layout {dictionary['layout']!r}")
    # `weights_only`: a .pt file is a pickle, and this one came off the network.
    return torch.load(_path(dictionary, layer), map_location="cpu", mmap=True, weights_only=True)


def install(dictionary: dict, layers: List[int]) -> None:
    from huggingface_hub import hf_hub_download

    with watched_download(dictionary["repository"]):
        for layer in layers:
            hf_hub_download(dictionary["repository"], _file(dictionary, layer))


def load(dictionary: dict, layer: int, device: str) -> Layer:
    import torch

    key = (dictionary["repository"], _file(dictionary, layer), device)
    if key in _loaded:
        _loaded.move_to_end(key)
        return _loaded[key]
    while len(_loaded) >= MAX_LOADED:
        _loaded.popitem(last=False)
    tensors = _tensors(dictionary, layer)
    loaded = Layer(
        tensors["W_enc"].to(device=device, dtype=torch.float32),
        tensors["b_enc"].to(device=device, dtype=torch.float32),
        int(dictionary["top_k"]),
    )
    _loaded[key] = loaded
    return loaded


def encode_rows(layer: Layer, states: Any) -> Any:
    import torch

    return torch.cat([
        layer.encode(states[start : start + ENCODE_ROWS])
        for start in range(0, states.shape[0], ENCODE_ROWS)
    ])


class FitCheck:
    """The share of hidden-state variance a layer's dictionary reconstructs."""

    def __init__(self, dictionary: dict, layer: int, device: str):
        import torch

        self.encoder = load(dictionary, layer, device)
        tensors = _tensors(dictionary, layer)
        self.decoder = tensors["W_dec"].to(device=device, dtype=torch.float32)
        self.bias = tensors["b_dec"].to(device=device, dtype=torch.float32)
        self.count = 0
        self.sum = torch.zeros_like(self.bias)
        self.squares = 0.0
        self.residual = 0.0

    def add(self, states: Any) -> None:
        rebuilt = encode_rows(self.encoder, states) @ self.decoder.T + self.bias
        self.count += states.shape[0]
        self.sum += states.sum(dim=0)
        self.squares += float((states * states).sum())
        self.residual += float(((states - rebuilt) ** 2).sum())

    def explained(self) -> float:
        if self.count < 2:
            raise ValueError("Too few tokens to measure a dictionary on")
        variance = self.squares - float((self.sum * self.sum).sum()) / self.count
        return 1.0 - self.residual / variance
