"""How the Python worker loads its models.

    python3 -m unittest discover -s crates/worker/tests -v

The first case needs nothing but Python. The second loads and embeds with the
real libraries, so it runs only under an interpreter that has the packages in
`crates/worker/requirements.txt`, such as a base environment Wilkes has built.
It downloads nothing: its checkpoints are made here, with random weights.
"""

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

WORKER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WORKER))

from wilkes_python_worker import models  # noqa: E402

NOMIC_MODELS = ("nomic-ai/nomic-embed-text-v1", "nomic-ai/nomic-embed-text-v1.5")
NOMIC_WIDTH = 768
HAS_LIBRARIES = all(
    importlib.util.find_spec(name)
    for name in ("sentence_transformers", "transformers", "torch", "safetensors")
)


class RemoteCodeTests(unittest.TestCase):
    """Whose implementation of a model is asked for."""

    def loads_of(self, model_id, failures=0):
        calls = []

        def load(requested, **kwargs):
            calls.append((requested, kwargs))
            if len(calls) <= failures:
                raise ValueError("no SDPA here")
            return types.SimpleNamespace(default_prompt_name=None, max_seq_length=512)

        library = types.SimpleNamespace(SentenceTransformer=load)
        hub = types.ModuleType("huggingface_hub")
        constants = types.ModuleType("huggingface_hub.constants")
        constants.HF_HUB_CACHE = "/nonexistent"
        hub.constants = constants
        models.get_model.cache_clear()
        self.addCleanup(models.get_model.cache_clear)
        with mock.patch.dict(sys.modules, {
            "sentence_transformers": library,
            "huggingface_hub": hub,
            "huggingface_hub.constants": constants,
        }), mock.patch.object(models, "emit"):
            models.get_model(model_id, "cpu")
        return calls

    def test_nomic_models_never_load_their_own_code(self):
        for model_id in NOMIC_MODELS:
            with self.subTest(model_id):
                calls = self.loads_of(model_id, failures=1)
                self.assertEqual(len(calls), 2)
                for requested, kwargs in calls:
                    self.assertEqual(requested, model_id)
                    self.assertIs(kwargs["trust_remote_code"], False)

    def test_other_models_may_load_their_own_code(self):
        for model_id in ("reasonir/ReasonIR-8B", "nomic-ai/nomic-embed-text-v2-moe"):
            with self.subTest(model_id):
                for _, kwargs in self.loads_of(model_id, failures=1):
                    self.assertIs(kwargs["trust_remote_code"], True)


#: The fields of the published config.json that shape the network, with one
#: layer in place of twelve.
NOMIC_CONFIG = {
    "activation_function": "swiglu",
    "architectures": ["NomicBertModel"],
    "auto_map": {
        "AutoConfig": "nomic-ai/nomic-bert-2048--configuration_hf_nomic_bert.NomicBertConfig",
        "AutoModel": "nomic-ai/nomic-bert-2048--modeling_hf_nomic_bert.NomicBertModel",
    },
    "head_dim": 64,
    "hidden_act": "silu",
    "hidden_size": NOMIC_WIDTH,
    "intermediate_size": 3072,
    "layer_norm_eps": 1e-12,
    "model_type": "nomic_bert",
    "n_embd": NOMIC_WIDTH,
    "n_head": 12,
    "n_inner": 3072,
    "n_layer": 1,
    "num_attention_heads": 12,
    "num_hidden_layers": 1,
    "pad_token_id": 0,
    "torch_dtype": "float32",
    "type_vocab_size": 2,
}
NOMIC_POSITIONS = {
    "nomic-ai/nomic-embed-text-v1": {
        "max_position_embeddings": 8192,
        "rope_parameters": {"rope_theta": 1000.0, "rope_type": "dynamic", "factor": 2.0},
    },
    "nomic-ai/nomic-embed-text-v1.5": {
        "max_position_embeddings": 2048,
        "rope_parameters": {"rope_theta": 1000.0, "rope_type": "default"},
    },
}
VOCABULARY = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]", "one", "two", "three", "four"]

#: Run in a process of its own: where the cache is gets read once, at import.
LOAD_AND_EMBED = """
import json, sys
sys.path.insert(0, sys.argv[1])
from wilkes_python_worker.models import get_model, safe_encode
model = get_model(sys.argv[2], "cpu")
vectors = safe_encode(model, ["one", "two three four"])
print("RESULT " + json.dumps({
    "module": type(model[0].auto_model).__module__,
    "shape": list(vectors.shape),
    "lengths": [float((v * v).sum()) for v in vectors],
    "alike": float((vectors[0] * vectors[1]).sum()),
}))
"""


def write_nomic_checkpoint(hub, model_id):
    """`model_id` in the cache layout of the Hub, with its tensors' real names."""
    import torch
    from safetensors.torch import save_file

    commit = "0" * 40
    repo = hub / f"models--{model_id.replace('/', '--')}"
    snapshot = repo / "snapshots" / commit
    (snapshot / "1_Pooling").mkdir(parents=True)
    (repo / "refs").mkdir()
    (repo / "refs" / "main").write_text(commit)

    def write(name, value):
        (snapshot / name).write_text(json.dumps(value))

    write("config.json", {
        **NOMIC_CONFIG, **NOMIC_POSITIONS[model_id], "vocab_size": len(VOCABULARY),
    })
    write("modules.json", [
        {"idx": 0, "name": "0", "path": "", "type": "sentence_transformers.models.Transformer"},
        {"idx": 1, "name": "1", "path": "1_Pooling", "type": "sentence_transformers.models.Pooling"},
    ])
    write("1_Pooling/config.json", {
        "word_embedding_dimension": NOMIC_WIDTH, "pooling_mode_mean_tokens": True,
    })
    write("sentence_bert_config.json", {"max_seq_length": 8192, "do_lower_case": False})
    write("tokenizer_config.json", {
        "tokenizer_class": "BertTokenizer", "model_max_length": 8192,
    })
    (snapshot / "vocab.txt").write_text("\n".join(VOCABULARY) + "\n")

    torch.manual_seed(0)
    shapes = {
        "embeddings.word_embeddings.weight": (len(VOCABULARY), NOMIC_WIDTH),
        "embeddings.token_type_embeddings.weight": (2, NOMIC_WIDTH),
        "encoder.layers.0.attn.Wqkv.weight": (3 * NOMIC_WIDTH, NOMIC_WIDTH),
        "encoder.layers.0.attn.out_proj.weight": (NOMIC_WIDTH, NOMIC_WIDTH),
        "encoder.layers.0.mlp.fc11.weight": (3072, NOMIC_WIDTH),
        "encoder.layers.0.mlp.fc12.weight": (3072, NOMIC_WIDTH),
        "encoder.layers.0.mlp.fc2.weight": (NOMIC_WIDTH, 3072),
    }
    tensors = {name: torch.randn(shape) * 0.05 for name, shape in shapes.items()}
    for norm in ("emb_ln", "encoder.layers.0.norm1", "encoder.layers.0.norm2"):
        tensors[f"{norm}.weight"] = torch.ones(NOMIC_WIDTH)
        tensors[f"{norm}.bias"] = torch.zeros(NOMIC_WIDTH)
    save_file(tensors, snapshot / "model.safetensors", {"format": "pt"})


@unittest.skipUnless(HAS_LIBRARIES, "needs the packages in crates/worker/requirements.txt")
class NomicLoadingTests(unittest.TestCase):
    """The load itself, on the Transformers this interpreter has."""

    def test_nomic_models_load_and_embed_at_the_listed_width(self):
        for model_id in NOMIC_MODELS:
            with self.subTest(model_id), tempfile.TemporaryDirectory() as home:
                write_nomic_checkpoint(Path(home) / "hub", model_id)
                ran = subprocess.run(
                    [sys.executable, "-c", LOAD_AND_EMBED, str(WORKER), model_id],
                    env={**os.environ, "HF_HOME": home, "HF_HUB_CACHE": f"{home}/hub",
                         "HF_HUB_OFFLINE": "1"},
                    capture_output=True, text=True,
                )
                self.assertEqual(ran.returncode, 0, ran.stderr)
                result = json.loads(next(
                    line.removeprefix("RESULT ")
                    for line in ran.stdout.splitlines()
                    if line.startswith("RESULT ")
                ))
                self.assertTrue(
                    result["module"].startswith("transformers.models.nomic_bert"), result
                )
                self.assertEqual(result["shape"], [2, NOMIC_WIDTH])
                for length in result["lengths"]:
                    self.assertAlmostEqual(length, 1.0, places=4)
                self.assertLess(result["alike"], 0.999)
                # A tensor whose name was not recognized is left random, and
                # Transformers only mentions it.
                self.assertNotIn("MISSING", ran.stderr)
                self.assertNotIn("UNEXPECTED", ran.stderr)


if __name__ == "__main__":
    unittest.main()
