"""Linear readouts over a reader's hidden states: fitting and scoring them.

Numpy only, so it runs in every model's environment. The vectors never leave
the worker: what comes back is one weight vector and how well it does on items
it was not fitted on.
"""

from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Sequence, Tuple

import numpy as np

#: Share of the groups kept aside to score the fitted readout.
HELD_OUT = 0.3
FOLDS = 5

#: Ridge strength of the probe, on standardised inputs. Items are far fewer
#: than dimensions, so without it any labelling can be separated.
PROBE_PENALTY = 1.0
PROBE_STEPS = 50


@dataclass
class Fitted:
    weights: np.ndarray
    bias: float


def auc(scores: Sequence[float], labels: Sequence[bool]) -> float:
    """The chance a positive item outscores a negative one, ties counting half."""
    scores = np.asarray(scores, dtype=np.float64)
    labels = np.asarray(labels, dtype=bool)
    positive, negative = int(labels.sum()), int((~labels).sum())
    if not positive or not negative:
        raise ValueError("An AUC needs items of both classes")
    order = np.argsort(scores, kind="mergesort")
    ranks = np.empty(len(scores))
    ranks[order] = np.arange(1, len(scores) + 1)
    for value in np.unique(scores):
        tied = scores == value
        ranks[tied] = ranks[tied].mean()
    return float((ranks[labels].sum() - positive * (positive + 1) / 2) / (positive * negative))


def scored(scores: np.ndarray, held: np.ndarray) -> List[list]:
    """Position and score of each item in `held`. The host, which knows what
    each one is, grades them, with error bars."""
    return [[int(item), float(score)] for item, score in zip(np.flatnonzero(held), scores)]


def fit_direction(vectors: np.ndarray, labels: np.ndarray) -> Fitted:
    """The difference of class means, scaled so that they land at ±1."""
    high, low = vectors[labels].mean(axis=0), vectors[~labels].mean(axis=0)
    weights = high - low
    norm = float(weights @ weights)
    if norm == 0:
        raise ValueError("The two classes have the same mean")
    weights = 2 * weights / norm
    return Fitted(weights, -float(weights @ (high + low) / 2))


def fit_probe(vectors: np.ndarray, labels: np.ndarray) -> Fitted:
    """Ridge-penalised logistic regression, by Newton steps in the span of the
    items, which is as small as the items are few."""
    mean, spread = vectors.mean(axis=0), vectors.std(axis=0)
    spread = np.where(spread > 1e-6, spread, 1.0)
    inputs = (vectors - mean) / spread / np.sqrt(vectors.shape[1])
    gram = inputs @ inputs.T
    targets = labels.astype(np.float64)
    alpha, bias = np.zeros(len(labels)), 0.0
    count = len(labels)
    penalty = PROBE_PENALTY / count
    for _ in range(PROBE_STEPS):
        margin = gram @ alpha + bias
        chance = 1 / (1 + np.exp(-np.clip(margin, -30, 30)))
        curvature = np.maximum(chance * (1 - chance), 1e-6)
        working = margin + (targets - chance) / curvature
        system = np.empty((count + 1, count + 1))
        system[:count, :count] = gram + np.diag(penalty / curvature)
        system[:count, count] = 1
        system[count, :count] = 1
        system[count, count] = 0
        solved = np.linalg.solve(system, np.append(working, 0.0))
        step = np.abs(solved[:count] - alpha).max()
        alpha, bias = solved[:count], float(solved[count])
        if step < 1e-6:
            break
    weights = inputs.T @ alpha / spread / np.sqrt(vectors.shape[1])
    return Fitted(weights, bias - float(weights @ mean))


FITTERS = {"direction": fit_direction, "probe": fit_probe}


def split_groups(groups: Sequence[str], share: float, seed: int) -> np.ndarray:
    """Which items are held out, whole groups at a time: two sides of one pair
    on either side of the split would let the topic give the answer away."""
    names = sorted(set(groups))
    if len(names) < 2:
        raise ValueError("A held-out score needs at least two groups of items")
    order = np.random.default_rng(seed).permutation(len(names))
    chosen = {names[i] for i in order[: max(1, round(len(names) * share))]}
    return np.array([group in chosen for group in groups])


def folds(groups: Sequence[str], count: int, seed: int) -> List[np.ndarray]:
    names = sorted(set(groups))
    count = min(count, len(names))
    order = np.random.default_rng(seed).permutation(len(names))
    fold_of = {names[i]: position % count for position, i in enumerate(order)}
    return [np.array([fold_of[g] == fold for g in groups]) for fold in range(count)]


def both_classes(labels: np.ndarray) -> bool:
    return bool(labels.any() and (~labels).any())


def cross_validated(
    kind: str, vectors: np.ndarray, labels: np.ndarray, groups: Sequence[str],
    check: Callable[[], None],
) -> float:
    scores = np.full(len(labels), np.nan)
    for held in folds(groups, FOLDS, seed=1):
        check()
        if not both_classes(labels[~held]):
            continue
        fitted = FITTERS[kind](vectors[~held], labels[~held])
        scores[held] = vectors[held] @ fitted.weights + fitted.bias
    reached = ~np.isnan(scores)
    return auc(scores[reached], labels[reached])


def fit_best_layer(
    kind: str, by_layer: Dict[int, np.ndarray], labels: np.ndarray, groups: Sequence[str],
    check: Callable[[], None],
) -> dict:
    """Choose the layer on the fitting items alone, then score it on the rest.
    `check` runs before every fit, and raises to stop."""
    held = split_groups(groups, HELD_OUT, seed=0)
    if not both_classes(labels[held]) or not both_classes(labels[~held]):
        raise ValueError("Both classes are needed on each side of the held-out split")
    kept = [g for g, out in zip(groups, held) if not out]
    by_score = {
        layer: cross_validated(kind, vectors[~held], labels[~held], kept, check)
        for layer, vectors in by_layer.items()
    }
    layer = max(sorted(by_score), key=by_score.__getitem__)
    vectors = by_layer[layer]
    check()
    fitted = FITTERS[kind](vectors[~held], labels[~held])
    return {
        "layer": layer,
        "weights": fitted.weights.astype(np.float32).tolist(),
        "bias": fitted.bias,
        "held_out_scores": scored(vectors[held] @ fitted.weights + fitted.bias, held),
        "layer_scores": [[l, s] for l, s in sorted(by_score.items())],
    }


def choose_features(
    by_layer: Dict[int, np.ndarray], labels: np.ndarray, groups: Sequence[str], count: int
) -> dict:
    """The features that separate the classes, kept only if they still do on
    items they were not chosen on."""
    held = split_groups(groups, HELD_OUT, seed=0)
    if not both_classes(labels[held]) or not both_classes(labels[~held]):
        raise ValueError("Both classes are needed on each side of the held-out split")
    best = None
    for layer, activations in sorted(by_layer.items()):
        train, train_labels = activations[~held], labels[~held]
        spread = train.std(axis=0)
        firing = np.flatnonzero(spread > 1e-6)
        if not len(firing):
            continue
        gap = (train[train_labels].mean(axis=0) - train[~train_labels].mean(axis=0))[firing]
        effect = gap / spread[firing]
        strongest = np.argsort(-np.abs(effect))[: count * 4]
        graded: List[Tuple[float, int, float]] = []
        for position in strongest:
            feature = int(firing[position])
            sign = 1.0 if effect[position] > 0 else -1.0
            graded.append((auc(sign * train[:, feature], train_labels), feature, sign / spread[feature]))
        graded.sort(reverse=True)
        chosen = graded[:count]
        features = [feature for _, feature, _ in chosen]
        weights = np.array([weight for _, _, weight in chosen])
        fit = auc(train[:, features] @ weights, train_labels)
        if best is None or fit > best[0]:
            best = (fit, layer, features, weights)
    if best is None:
        raise ValueError("No feature of this dictionary fires on these items")
    _, layer, features, weights = best
    held_scores = by_layer[layer][held][:, features]
    kept = [
        (feature, weight) for column, (feature, weight) in enumerate(zip(features, weights))
        if auc(np.sign(weight) * held_scores[:, column], labels[held]) > 0.5
    ]
    if not kept:
        raise ValueError("No feature separates these classes on held-out items")
    final = by_layer[layer][held][:, [f for f, _ in kept]] @ np.array([w for _, w in kept])
    return {
        "layer": layer,
        "features": [[feature, float(weight)] for feature, weight in kept],
        "held_out_scores": scored(final, held),
    }
