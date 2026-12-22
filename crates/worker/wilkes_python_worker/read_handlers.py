"""Read requests: one operation of one reader, answered with one event."""

import traceback
from functools import lru_cache
from typing import Any, Dict, List, Optional

import numpy as np

from . import dictionaries, readouts
from .handlers import unmet_need
from .ipc import emit
from .protocol import (
    ReadRequest,
    WorkerRequest,
    event_cancelled,
    event_done,
    event_error,
    event_read,
)
from .reading import Cancelled, Reader, cancel_token, load_reader, span_tokens


#: The reader, the verifier a draft is put to after it, the model that explains
#: what the verifier doubts, and the one that answers the writer's own questions.
@lru_cache(maxsize=4)
def get_reader(
    engine: str, model_id: str, device: str, ignore_repo_code: bool, quantise: Optional[int]
) -> Reader:
    return load_reader(engine, model_id, device, ignore_repo_code, quantise)


def read(request: WorkerRequest) -> None:
    operation: ReadRequest = request["read"]
    cancel_token.begin(operation["id"])
    try:
        if operation["op"] == "dictionary_install":
            dictionaries.install(operation["dictionary"], operation["layers"])
            result: dict = {"kind": "installed"}
        else:
            reader = get_reader(
                request["engine"]["Read"], request["model"],
                request.get("device", "auto"), request["ignore_repo_code"],
                operation.get("quantise"),
            )
            result = OPERATIONS[operation["op"]](reader, operation)
    except Cancelled:
        emit(event_cancelled())
        return
    except Exception as error:
        need = unmet_need(error)
        emit(need if need else event_error(traceback.format_exc()))
        return
    finally:
        cancel_token.end()
    emit(event_read(result))
    emit(event_done())


def capability(reader: Reader, _: ReadRequest) -> dict:
    return {"kind": "capability", **reader.capability()}


def token_logprobs(reader: Reader, request: ReadRequest) -> dict:
    return {"kind": "token_logprobs", **reader.token_logprobs(
        request["context"], request["text"], request["alternatives"],
        request["expect"], request.get("reading"),
    )}


def continuations(reader: Reader, request: ReadRequest) -> dict:
    return {
        "kind": "continuations",
        "items": reader.continuations(request["items"]),
    }


def judgements(reader: Reader, request: ReadRequest) -> dict:
    return {
        "kind": "judgements",
        "items": reader.judgements(request["items"], request["answers"]),
    }


def expectations(reader: Reader, request: ReadRequest) -> dict:
    return {
        "kind": "expectations",
        "items": reader.expectations(request["contexts"], request["tokens"]),
    }


def hidden_states(reader: Reader, request: ReadRequest) -> dict:
    return {
        "kind": "hidden_states",
        "items": [
            item["spans"] for item in
            reader.hidden_states(request["items"], request["layers"], request["pooled"])
        ],
    }


def attention(reader: Reader, request: ReadRequest) -> dict:
    return {"kind": "attention", "weights": reader.attention(
        request["text"], request["queries"], request["keys"], request.get("layers")
    )}


def attribution(reader: Reader, request: ReadRequest) -> dict:
    return {"kind": "attribution", "contributions": reader.attribution(
        request["text"], request["target"], request["sources"]
    )}


def measure(reader: Reader, request: ReadRequest) -> dict:
    """One number per item, span and probe: the readouts, then the bindings."""
    from .mlx_reading import MlxReader

    items, probes, bindings = request["items"], request["readouts"], request["bindings"]
    if isinstance(reader, MlxReader) and probes and not bindings:
        return {"kind": "measure", "items": reader.measure_probes(items, probes)}

    import torch
    layers = sorted({p["layer"] for p in probes} | {b["layer"] for b in bindings})
    weights = [torch.tensor(p["weights"], device=reader.device) for p in probes]
    features = [
        (
            torch.tensor([f for f, _ in b["features"]], dtype=torch.long, device=reader.device),
            torch.tensor([w for _, w in b["features"]], device=reader.device),
        )
        for b in bindings
    ]
    biases = [p["bias"] for p in probes] + [0.0] * len(bindings)
    results: List[Any] = [None] * len(items)

    def visit(row: int, offsets: list, states: Dict[int, Any]) -> None:
        spans = [span_tokens(offsets, span) for span in items[row]["spans"]]
        if not spans:
            results[row] = []
            return

        def pooled(rows: Any) -> Any:
            return torch.stack([rows[tokens].mean(dim=0) for tokens in spans])

        means = {layer: pooled(states[layer]) for layer in {p["layer"] for p in probes}}
        columns = [means[p["layer"]] @ w for p, w in zip(probes, weights)]
        encoded: Dict[tuple, Any] = {}
        for binding, (chosen, w) in zip(bindings, features):
            key = (binding["dictionary"]["repository"], binding["layer"])
            if key not in encoded:
                layer = dictionaries.load(binding["dictionary"], binding["layer"], reader.device)
                encoded[key] = pooled(dictionaries.encode_rows(layer, states[binding["layer"]]))
            columns.append(encoded[key][:, chosen] @ w.to(encoded[key].dtype))
        # Off the device once for an item: every number fetched alone waits.
        results[row] = [
            [value + bias for value, bias in zip(line, biases)]
            for line in torch.stack(columns, dim=1).tolist()
        ]

    reader.span_states(items, layers, visit)
    return {"kind": "measure", "items": results}


def _labelled(items: List[dict]) -> tuple:
    return (
        np.array([item["label"] for item in items], dtype=bool),
        [item["group"] for item in items],
    )


def _visit_spans(reader: Reader, items: List[dict], layers: List[int], visit: Any) -> None:
    """Run `visit(row, {layer: states of the span})` for every item. A text that
    several items are about is read once."""
    rows: Dict[str, List[int]] = {}
    for row, item in enumerate(items):
        rows.setdefault(item["text"], []).append(row)
    about = list(rows.values())

    def visit_text(text: int, offsets: list, states: Dict[int, Any]) -> None:
        for row in about[text]:
            tokens = span_tokens(offsets, items[row]["span"])
            visit(row, {layer: states[layer][tokens] for layer in layers})

    reader.span_states([{"text": text} for text in rows], layers, visit_text)


def fit_readout(reader: Reader, request: ReadRequest) -> dict:
    items, layers = request["items"], request["layers"]
    vectors = {
        layer: np.empty((len(items), reader.hidden_size), dtype=np.float64)
        for layer in layers
    }

    def visit(row: int, states: Dict[int, Any]) -> None:
        for layer in layers:
            vectors[layer][row] = states[layer].mean(dim=0).cpu().numpy()

    _visit_spans(reader, items, layers, visit)
    labels, groups = _labelled(items)
    return {"kind": "readout", **readouts.fit_best_layer(
        request["probe"], vectors, labels, groups, cancel_token.check
    )}


def fit_features(reader: Reader, request: ReadRequest) -> dict:
    items, dictionary = request["items"], request["dictionary"]
    labels, groups = _labelled(items)
    activations: Dict[int, np.ndarray] = {}
    # A layer at a time: each encoder is hundreds of megabytes.
    for layer in request["layers"]:
        encoder = dictionaries.load(dictionary, layer, reader.device)
        rows = np.zeros((len(items), encoder.encoder.shape[0]), dtype=np.float32)

        def visit(row: int, states: Dict[int, Any]) -> None:
            rows[row] = dictionaries.encode_rows(
                encoder, states[layer]
            ).mean(dim=0).cpu().numpy()

        _visit_spans(reader, items, [layer], visit)
        activations[layer] = rows
    cancel_token.check()
    return {
        "kind": "features",
        **readouts.choose_features(activations, labels, groups, request["count"]),
    }


def dictionary_fit(reader: Reader, request: ReadRequest) -> dict:
    items = [{"text": text} for text in request["texts"]]
    explained = []
    for layer in request["layers"]:
        check = dictionaries.FitCheck(request["dictionary"], layer, reader.device)
        # Without the anchor: its state is an outlier many times the size of
        # any other, and no dictionary is trained on it.
        reader.span_states(items, [layer], lambda _row, _offsets, s: check.add(s[layer][1:]))
        explained.append([layer, check.explained()])
    return {"kind": "dictionary_fit", "explained": explained}


OPERATIONS = {
    "capability": capability,
    "token_logprobs": token_logprobs,
    "continuations": continuations,
    "judgements": judgements,
    "expectations": expectations,
    "hidden_states": hidden_states,
    "attention": attention,
    "attention_batch": lambda reader, req: {
        "kind": "attention_batch", "items": reader.attention_batch(req["items"], req.get("layers"))
    },
    "attribution": attribution,
    "measure": measure,
    "fit_readout": fit_readout,
    "fit_features": fit_features,
    "dictionary_fit": dictionary_fit,
}
