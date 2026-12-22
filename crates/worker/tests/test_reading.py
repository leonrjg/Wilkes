"""How the Python worker reads: the numbers, the fitting and the protocol.

    python3 -m unittest discover -s crates/worker/tests -v

Needs the packages in `crates/worker/requirements.txt`, and downloads nothing:
the models are made here, tiny and with random weights. One has full attention
in every layer, the other mixes it with linear attention, whose state cannot be
rolled back. Where `mlx-lm` is installed the same tests run on the MLX engine.
"""

import importlib.util
import json
import math
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

WORKER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WORKER))

HAS_LIBRARIES = all(
    importlib.util.find_spec(name)
    for name in ("transformers", "torch", "tokenizers", "safetensors", "numpy")
)
WORDS = ("the harbour freezes in january and ferries stop because ice there are "
         "three reasons first cost second time third people who live here").split()
TEXT = " ".join(WORDS[(i * 7 + i // 5) % len(WORDS)] for i in range(400))


def write_model(directory, kind):
    import torch
    from tokenizers import Tokenizer, models, pre_tokenizers
    from transformers import AutoModelForCausalLM, PreTrainedTokenizerFast

    vocabulary = {word: i for i, word in enumerate(["<end>", "<unk>", *dict.fromkeys(WORDS)])}
    tokenizer = Tokenizer(models.WordLevel(vocabulary, unk_token="<unk>"))
    tokenizer.pre_tokenizer = pre_tokenizers.Whitespace()
    PreTrainedTokenizerFast(
        tokenizer_object=tokenizer, eos_token="<end>", unk_token="<unk>"
    ).save_pretrained(directory)
    shape = {
        "vocab_size": len(vocabulary), "hidden_size": 32, "intermediate_size": 64,
        "num_hidden_layers": 4, "num_attention_heads": 4, "num_key_value_heads": 2,
        "head_dim": 8, "max_position_embeddings": 2048,
    }
    if kind == "hybrid":
        from transformers.models.qwen3_5 import Qwen3_5TextConfig
        # The interval says for `mlx-lm` what the list says for Transformers.
        config = Qwen3_5TextConfig(**shape, full_attention_interval=2, layer_types=[
            "linear_attention", "full_attention", "linear_attention", "full_attention",
        ])
    else:
        from transformers import Qwen3Config
        config = Qwen3Config(**shape)
    torch.manual_seed(0)
    model = AutoModelForCausalLM.from_config(config)
    model.save_pretrained(directory)


def held_out(fitted, labels):
    """The scores of the items kept out of a fit, and their labels."""
    scores = fitted["held_out_scores"]
    return [score for _, score in scores], [labels[item] for item, _ in scores]


class SharedReaderTests:
    """What every engine has to get right."""

    engine = ""
    kinds = ("full", "hybrid")
    #: Arithmetic differs between a chunked and a whole pass by rounding alone.
    places = 4
    device = "cpu"
    #: Which model the test over stdin serves.
    served = "hybrid"

    def held_out_auc(self, fitted, items):
        from wilkes_python_worker import readouts

        return readouts.auc(*held_out(fitted, [item["label"] for item in items]))

    @classmethod
    def setUpClass(cls):
        from wilkes_python_worker import reading

        cls.home = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.home.cleanup)
        cls.reading = reading
        cls.readers = {}
        for kind in cls.kinds:
            path = Path(cls.home.name) / kind
            write_model(path, kind)
            cls.readers[kind] = reading.load_reader(cls.engine, str(path), cls.device, False)

    def each(self):
        for kind, reader in self.readers.items():
            reader.readings.clear()
            reader.checkpoints.clear()
            with self.subTest(kind):
                yield kind, reader

    def whole(self, reader, text):
        return [r.logprob for r in reader._read_whole(reader.encode(text)[0])[0]]

    def test_capability_reports_the_layers_that_expose_attention(self):
        for kind, reader in self.each():
            report = reader.capability()
            self.assertEqual(report["attention_layers"], self.attention_layers[kind])
            self.assertEqual(report["layers"], 4)
            self.assertGreater(report["resident_bytes"], 0)
            self.assertIn("prefix_reuse", report["operations"])
            self.assertTrue(report["revision"].startswith("files-"))
            self.assertGreater(report["bytes_per_token"], 0)

    def test_extending_a_reading_gives_the_numbers_of_reading_it_whole(self):
        head = " ".join(TEXT.split()[:300])
        for _, reader in self.each():
            for text in (TEXT, head + " ice stop", head + " ice stop here", head, TEXT):
                got = [t["logprob"] for t in reader.token_logprobs("", text, 2, 0, "k")["tokens"]]
                for a, b in zip(got, self.whole(reader, text), strict=True):
                    self.assertAlmostEqual(a, b, places=self.places)

    def test_the_alternatives_are_the_likeliest_tokens(self):
        import numpy as np

        count = self.reading.MAX_ALTERNATIVES
        for _, reader in self.each():
            ids, _ = reader.encode(TEXT)
            rows = reader.whole(ids)
            rows = np.asarray(rows.cpu() if hasattr(rows, "cpu") else rows, dtype=np.float64)
            logprobs = rows - np.log(np.exp(rows - rows.max(-1, keepdims=True)).sum(-1,
                                     keepdims=True)) - rows.max(-1, keepdims=True)
            records = reader._read_whole(ids)[0]
            for record, row in zip(records, logprobs[:-1], strict=True):
                expected = np.sort(row)[::-1][:count]
                got = [value for _, value in record.alternatives]
                for a, b in zip(got, expected, strict=True):
                    self.assertAlmostEqual(a, b, places=self.places)
                for token, value in record.alternatives:
                    self.assertAlmostEqual(row[token], value, places=self.places)

    def test_an_edit_near_the_end_does_not_read_the_start_again(self):
        for _, reader in self.each():
            reader.token_logprobs("", TEXT, 1, 0, "k")
            with mock.patch.object(reader, "step", wraps=reader.step) as step:
                reader.token_logprobs("", TEXT + " ice", 1, 0, "k")
            read = sum(len(call.args[0]) for call in step.call_args_list)
            self.assertLessEqual(read, self.reading.CHUNK_TOKENS + 1)

    def test_only_what_predicts_a_wanted_token_goes_through_the_output_head(self):
        for _, reader in self.each():
            with mock.patch.object(reader, "step", wraps=reader.step) as step:
                reader.continuations([{"context": TEXT, "candidates": [" ice", " stop"]}])
            predicting = [call.args[2] for call in step.call_args_list if call.args[2]]
            # The last word of the context, which says how likely both are.
            self.assertEqual(predicting, [1])
            # Read in the fewest passes: the context goes with it.
            self.assertEqual(len(step.call_args_list), -(-len(reader.encode(TEXT)[0])
                                                         // self.reading.QUIET_CHUNK_TOKENS))

    def test_single_token_choices_do_not_copy_the_context_for_each_answer(self):
        for _, reader in self.each():
            choices = [" ice", " stop"]
            with mock.patch.object(reader, "saved", wraps=reader.saved) as saved:
                got = reader.continuations([{"context": TEXT, "candidates": choices}])[0]
            saved.assert_not_called()
            for score, choice in zip(got, choices, strict=True):
                self.assertEqual(score["tokens"], 1)
                self.assertAlmostEqual(score["logprob"], self.whole(reader, TEXT + choice)[-1],
                                       places=self.places)

    def test_a_reading_made_for_a_question_is_recorded_when_its_text_is_asked_for(self):
        for _, reader in self.each():
            reader.continuations([{"context": TEXT, "candidates": [" ice"]}])
            for text in (TEXT, TEXT + " ice"):
                got = [t["logprob"] for t in reader.token_logprobs("", text, 2, 0, "k")["tokens"]]
                for a, b in zip(got, self.whole(reader, text), strict=True):
                    self.assertAlmostEqual(a, b, places=self.places)

    def test_the_same_question_about_more_of_a_text_reads_only_what_is_new(self):
        for _, reader in self.each():
            words = TEXT.split()
            ask = lambda count: reader.continuations(
                [{"context": " ".join(words[:count]) + "\n\nthe ice", "candidates": [" stop"]}])
            ask(300)
            with mock.patch.object(reader, "step", wraps=reader.step) as step:
                got = ask(310)
            # Ten words, the question, and the last word before either.
            self.assertLessEqual(sum(len(call.args[0]) for call in step.call_args_list), 14)
            reader.checkpoints.clear()
            self.assertAlmostEqual(
                got[0][0]["logprob"], ask(310)[0][0]["logprob"], places=self.places)

    def test_a_cancelled_reading_is_not_taken_for_the_text_before_it(self):
        words = TEXT.split()
        other = " ".join(reversed(words))
        for _, reader in self.each():
            reader.token_logprobs("", TEXT, 1, 0, "k")
            passes = []

            def cancelled(ids, cache, keep):
                passes.append(len(ids))
                if len(passes) == 3:
                    raise self.reading.Cancelled()
                return step(ids, cache, keep)

            step = reader.step
            with mock.patch.object(reader, "step", side_effect=cancelled):
                with self.assertRaises(self.reading.Cancelled):
                    reader.token_logprobs("", other, 1, 0, "k")
            for text in (TEXT, other):
                got = [t["logprob"] for t in reader.token_logprobs("", text, 1, 0, "k")["tokens"]]
                for a, b in zip(got, self.whole(reader, text), strict=True):
                    self.assertAlmostEqual(a, b, places=self.places)
            # What was read before the cancel is not read again.
            with self.assertRaises(self.reading.Cancelled):
                passes.clear()
                with mock.patch.object(reader, "step", side_effect=cancelled):
                    reader.token_logprobs("", TEXT, 1, 0, "k")
            with mock.patch.object(reader, "step", wraps=step) as again:
                reader.token_logprobs("", TEXT, 1, 0, "k")
            self.assertLess(sum(len(call.args[0]) for call in again.call_args_list),
                            len(reader.encode(TEXT)[0]) - self.reading.CHUNK_TOKENS)

    def limited(self, reader, limit):
        return mock.patch.object(
            reader, "checkpoints", self.reading.Checkpoints(reader, limit))

    def test_checkpoints_stay_within_their_limit_and_what_is_left_still_reads_right(self):
        words = TEXT.split()
        for _, reader in self.each():
            reader.token_logprobs("", " ".join(words[:200]), 1, 0, "k")
            limit = 3 * max(c.bytes for c in reader.checkpoints.all())
            reader.readings.clear()
            with self.limited(reader, limit):
                for count in (*range(70, 200, 3), 390):
                    text = " ".join(words[:count])
                    got = reader.token_logprobs("", text, 1, 0, "k")["tokens"]
                    held = reader.checkpoints.all()
                    self.assertEqual(reader.checkpoints.bytes, sum(c.bytes for c in held))
                    self.assertTrue(reader.checkpoints.bytes <= limit or len(held) == 1)
                for a, b in zip(got, self.whole(reader, text), strict=True):
                    self.assertAlmostEqual(a["logprob"], b, places=self.places)
                # The text just read is what is left, so more of it is cheap.
                with mock.patch.object(reader, "step", wraps=reader.step) as step:
                    reader.token_logprobs("", text + " ice", 1, 0, "k")
                self.assertEqual([len(call.args[0]) for call in step.call_args_list], [1])

    def test_texts_that_part_from_one_another_do_not_disturb_each_other(self):
        words = TEXT.split()
        parts = [" ".join(words[i : i + 60]) for i in range(0, 360, 60)]
        drafts = ["\n\n".join(p for p in parts if p is not left) for left in (None, *parts[1:])]
        items = [{"context": d + "\n\nthe ice", "candidates": [" stop", " first cost"]}
                 for d in drafts]
        for _, reader in self.each():
            alone = []
            for item in items:
                reader.checkpoints.clear()
                alone += reader.continuations([item])
            reader.checkpoints.clear()
            with mock.patch.object(reader, "step", wraps=reader.step) as step:
                once = reader.continuations(items)
            read = sum(len(call.args[0]) for call in step.call_args_list)
            again = reader.continuations(items[::-1])[::-1]
            for found in (once, again):
                for a, b in zip(sum(alone, []), sum(found, []), strict=True):
                    self.assertAlmostEqual(a["logprob"], b["logprob"], places=self.places)
            # The draft, what follows each paragraph left out, and the questions.
            self.assertLessEqual(read, 360 + 60 * (4 + 3 + 2 + 1) + 5 * len(items))

    def test_a_question_is_not_answered_from_past_what_it_asks(self):
        for _, reader in self.each():
            # Read as a draft first, so that there are checkpoints in the answer.
            reader.token_logprobs("", TEXT, 1, 0, "k")
            cut = len(" ".join(TEXT.split()[:100]))
            item = {"context": TEXT[:cut], "candidates": [TEXT[cut:]]}
            got = reader.continuations([item])[0][0]
            self.assertEqual(got["tokens"], 300)
            self.assertAlmostEqual(
                got["logprob"], sum(self.whole(reader, TEXT)[100:]), places=self.places - 2)

    def test_texts_gone_on_with_together_go_on_as_they_do_alone(self):
        words = TEXT.split()
        contexts = [" ".join(words[:count]) for count in (3, 40, 170, 390, 41)]
        for _, reader in self.each():
            together = reader.expectations(contexts, 6)
            self.assertTrue(any(together))
            for context, expected in zip(contexts, together, strict=True):
                alone = reader.token_logprobs("", context, 1, 6, None)["expected"]
                self.assertEqual(expected is None, alone is None)
                if alone:
                    self.assertEqual(
                        (expected["text"], expected["tokens"]), (alone["text"], alone["tokens"]))
                    self.assertAlmostEqual(
                        expected["logprob"], alone["logprob"], places=self.places - 1)

    def test_context_is_not_reported_and_offsets_are_into_the_text(self):
        for _, reader in self.each():
            result = reader.token_logprobs("the harbour ", "ice stop", 1, 0, None)
            self.assertEqual([(t["start"], t["end"]) for t in result["tokens"]], [(0, 3), (4, 8)])

    def test_cold_paragraph_batches_match_token_means(self):
        texts = ["the ice", TEXT, " ".join(TEXT.split()[:90]), " ".join(TEXT.split()[20:125])]
        for _, reader in self.each():
            batch = reader.continuations([{"context": "", "candidates": [t]} for t in texts])
            for text, (score,) in zip(texts, batch, strict=True):
                tokens = reader.token_logprobs("", text, 1, 0, None)["tokens"]
                self.assertEqual(score["tokens"], len(tokens))
                self.assertAlmostEqual(score["logprob"] / len(tokens),
                                       sum(t["logprob"] for t in tokens) / len(tokens),
                                       places=self.places)

    def test_continuations_score_alike_with_and_without_a_shared_prefix(self):
        items = [{"context": TEXT, "candidates": [" first cost", " ice"]},
                 {"context": "the ice", "candidates": [" stop"]}]
        for _, reader in self.each():
            with mock.patch.object(reader, "shared_context_tokens", 0):
                shared = reader.continuations(items)
            with mock.patch.object(reader, "shared_context_tokens", 10**9):
                batched = reader.continuations(items)
            for a, b in zip(sum(shared, []), sum(batched, [])):
                self.assertEqual(a["tokens"], b["tokens"])
                self.assertAlmostEqual(a["logprob"], b["logprob"], places=self.places)

    def places_of(self, text, *words):
        """Right behind the given words, counted from the start."""
        parts = text.split()
        return [len(" ".join(parts[:count])) for count in words]

    def odds(self, reader, items):
        """How much likelier "ice" is than "stop", per item and place."""
        return [[ice - stop for ice, stop in places]
                for places in reader.judgements(items, ["ice", "stop"])]

    def test_a_judgement_weighs_the_answers_where_it_is_asked(self):
        places = self.places_of(TEXT, 3, 40, 300, 400)
        for _, reader in self.each():
            ids, _ = reader.encode(TEXT)
            rows = reader.whole(ids[1:])
            ice, stop = (reader.tokenizer(w)["input_ids"][0] for w in ("ice", "stop"))
            (odds,) = self.odds(reader, [{"text": TEXT, "places": places}])
            for count, value in zip((3, 40, 300, 400), odds, strict=True):
                expected = float(rows[count - 1][ice] - rows[count - 1][stop])
                self.assertAlmostEqual(value, expected, places=self.places)
            (three,) = reader.judgements(
                [{"text": TEXT, "places": places}], ["ice", "stop", "cost"])
            for value, chances in zip(odds, three, strict=True):
                self.assertAlmostEqual(sum(math.exp(chance) for chance in chances), 1.0)
                self.assertAlmostEqual(chances[0] - chances[1], value, places=self.places)

    def test_a_text_judged_before_is_read_on_from_where_it_differs(self):
        head = " ".join(TEXT.split()[:300])
        texts = [(TEXT, 400), (head + " ice stop", 302), (head + " cost", 301)]
        for _, reader in self.each():
            alone = []
            for text, count in texts:
                reader.checkpoints.clear()
                item = {"text": text, "places": self.places_of(text, count)}
                alone += self.odds(reader, [item])
            reader.checkpoints.clear()
            self.odds(reader, [{"text": TEXT, "places": self.places_of(TEXT, 400)}])
            for (text, count), before in zip(texts[1:], alone[1:], strict=True):
                item = {"text": text, "places": self.places_of(text, count)}
                with mock.patch.object(reader, "step_at", wraps=reader.step_at) as step:
                    (after,) = self.odds(reader, [item])
                self.assertLess(sum(len(call.args[0]) for call in step.call_args_list), 100)
                self.assertAlmostEqual(after[0], before[0], places=self.places)

    def test_texts_that_share_a_start_are_read_on_from_the_point_they_name(self):
        head = " ".join(TEXT.split()[:300])
        texts = [f"{head} {end}" for end in ("ice stop", "cost ice", "stop cost")]
        for _, reader in self.each():
            alone = []
            for text in texts:
                reader.checkpoints.clear()
                alone += self.odds(reader, [{"text": text, "places": [len(text)]}])
            reader.checkpoints.clear()
            items = [{"text": text, "places": [len(text)], "shared": [len(head)]} for text in texts]
            with mock.patch.object(reader, "step_at", wraps=reader.step_at) as step:
                together = self.odds(reader, items)
            # The shared start once, and two words of each text.
            ids, _ = reader.encode(texts[0])
            self.assertEqual(
                sum(len(call.args[0]) for call in step.call_args_list), len(ids) - 1 + 2 * 2)
            for a, b in zip(sum(alone, []), sum(together, []), strict=True):
                self.assertAlmostEqual(a, b, places=self.places)

    def test_a_judgement_that_cannot_be_read_off_is_an_error(self):
        for _, reader in self.each():
            for places, answers in (([4], ["ice", "stop"]), ([], ["ice", "stop"]), ([11], ["ice"]),
                                    ([19, 11], ["ice", "stop"]), ([11], ["ice", "ice stop"])):
                with self.assertRaises(ValueError):
                    reader.judgements(
                        [{"text": "the harbour freezes", "places": places}], answers)

    def test_a_cancel_stops_a_judgement_between_two_passes(self):
        token = self.reading.cancel_token
        self.addCleanup(token.end)
        for _, reader in self.each():
            token.begin(9)
            original = reader.step_at

            def stop(ids, cache, rows):
                self.assertLessEqual(len(ids), self.reading.QUIET_CHUNK_TOKENS)
                found = original(ids, cache, rows)
                token.cancel(9)
                return found

            with mock.patch.object(reader, "step_at", side_effect=stop) as step:
                with self.assertRaises(self.reading.Cancelled):
                    reader.judgements(
                        [{"text": TEXT, "places": self.places_of(TEXT, 400)}], ["ice", "stop"])
            self.assertEqual(step.call_count, 1)
            token.end()

    def test_expected_continuation_is_the_likeliest_one(self):
        for _, reader in self.each():
            expected = reader.token_logprobs("", TEXT, 1, 2, "k")["expected"]
            if expected is not None:
                scored = reader.continuations(
                    [{"context": TEXT, "candidates": [" " + expected["text"]]}])
                self.assertAlmostEqual(scored[0][0]["logprob"], expected["logprob"], places=self.places - 1)

    def test_what_a_token_has_before_the_end_of_the_line_is_kept(self):
        words = {1: " Fine", 2: ".\n\n", 3: "\n", 4: " more"}

        class Scripted:
            anchor, context_length, prefix_reuse = 0, 100, True
            tokenizer = type("Tokenizer", (), {
                "eos_token_id": 0, "decode": lambda _, ids: "".join(words[i] for i in ids)})()
            token_text = lambda _, token: words[token]
            likeliest = lambda _, rows: [(row[0], -1.0) for row in rows]
            step_each = lambda _, tokens, cache: ([row[1:] for row in cache], [row[1:] for row in cache])

        def go_on(*rows, count=5):
            rows = [[*row, 4, 4, 4, 4, 4, 4] for row in rows]
            found = self.reading.Reader._go_on(Scripted(), [[9]] * len(rows), rows, rows, count)
            return [f and (f["text"], f["tokens"]) for f in found]

        self.assertEqual(go_on([1, 2], [1, 3], [2], [3], [0]), [(" Fine.", 1), (" Fine", 1), (".", 0), None, None])
        self.assertEqual(go_on([1, 2], count=1), [(" Fine", 1)])

    def test_padding_beside_a_longer_text_changes_no_state(self):
        item = {"text": "the ice", "spans": [(4, 7)]}
        for _, reader in self.each():
            alone = reader.hidden_states([item], [1], True)[0]["spans"][0][0][0]
            beside = reader.hidden_states(
                [item, {"text": TEXT, "spans": [(0, 3)]}], [1], True)[0]["spans"][0][0][0]
            for a, b in zip(alone, beside):
                self.assertAlmostEqual(a, b, places=self.places)

    def test_a_span_without_a_token_is_an_error(self):
        for _, reader in self.each():
            with self.assertRaises(ValueError):
                reader.hidden_states([{"text": "the ice", "spans": [(3, 4)]}], [1], True)

    def test_a_cancel_stops_a_pass(self):
        token = self.reading.cancel_token
        self.addCleanup(token.end)
        for _, reader in self.each():
            reader.readings.clear()
            token.begin(1)
            token.cancel(2)
            reader.token_logprobs("", "the ice", 1, 0, None)
            token.cancel(1)
            with self.assertRaises(self.reading.Cancelled):
                reader.token_logprobs("", "the ice", 1, 0, None)
            token.cancel(3)
            token.begin(3)
            with self.assertRaises(self.reading.Cancelled):
                token.check()
            token.end()

    def test_probes_asked_for_together_give_what_each_gives_alone(self):
        from wilkes_python_worker import read_handlers

        items = [{"text": "the ice there stop", "spans": [(4, 7), (0, 18)]},
                 {"text": TEXT, "spans": [(0, 11)]}]
        probes = [{"layer": layer, "weights": [0.1 * (i - layer) for i in range(32)], "bias": layer}
                  for layer in (0, 2, 2)]
        for _, reader in self.each():
            ask = lambda readouts: read_handlers.measure(
                reader, {"items": items, "bindings": [], "readouts": readouts})["items"]
            together, alone = ask(probes), [ask([probe]) for probe in probes]
            for i, item in enumerate(items):
                for j in range(len(item["spans"])):
                    for p in range(len(probes)):
                        self.assertAlmostEqual(
                            together[i][j][p], alone[p][i][j][0], places=self.places - 1)

    def test_a_measured_readout_is_the_readout_of_the_states(self):
        from wilkes_python_worker import read_handlers

        for _, reader in self.each():
            items = [{"text": "the ice there stop", "spans": [(4, 7), (8, 18)]}]
            weights = [0.1 * i for i in range(32)]
            got = read_handlers.measure(reader, {
                "items": items, "bindings": [],
                "readouts": [{"layer": 2, "weights": weights, "bias": 0.5}],
            })["items"][0]
            states = reader.hidden_states(items, [2], True)[0]["spans"]
            for line, span in zip(got, states):
                self.assertAlmostEqual(
                    line[0], sum(a * b for a, b in zip(span[0][0], weights)) + 0.5, places=self.places - 1)

    def test_readouts_and_features_are_fitted_and_scored_on_held_out_items(self):
        import torch
        from wilkes_python_worker import dictionaries, read_handlers

        items = []
        for i in range(40):
            for label, word in ((True, "ice"), (False, "people")):
                text = f"the {WORDS[i % 9]} {word} stop"
                start = text.index(word)
                items.append({"text": text, "span": (start, start + len(word)),
                              "label": label, "group": str(i)})
        dictionary = {"repository": "made/up", "files": {"1": "a", "2": "b"},
                      "top_k": 8, "layout": dictionaries.QWEN_TOPK}
        torch.manual_seed(1)
        encoder = torch.linalg.qr(torch.randn(32, 32))[0]
        encoder = torch.cat([encoder, -encoder])
        tensors = {"W_enc": encoder, "b_enc": torch.zeros(64),
                   "W_dec": encoder.T.contiguous(), "b_dec": torch.zeros(32)}
        for _, reader in self.each():
            for kind in ("direction", "probe"):
                fitted = read_handlers.fit_readout(
                    reader, {"items": items, "layers": [1, 2], "probe": kind})
                self.assertGreater(self.held_out_auc(fitted, items), 0.95)
                self.assertEqual(len(fitted["weights"]), 32)
                self.assertEqual([layer for layer, _ in fitted["layer_scores"]], [1, 2])
            dictionaries._loaded.clear()
            with mock.patch.object(dictionaries, "_tensors", return_value=tensors):
                found = read_handlers.fit_features(reader, {
                    "items": items, "layers": [1, 2], "dictionary": dictionary, "count": 4})
                fit = read_handlers.dictionary_fit(
                    reader, {"texts": [TEXT], "layers": [1], "dictionary": dictionary})
            dictionaries._loaded.clear()
            self.assertGreater(self.held_out_auc(found, items), 0.9)
            self.assertTrue(0 < fit["explained"][0][1] <= 1)

    def test_a_text_several_items_are_about_is_read_once(self):
        from wilkes_python_worker import read_handlers

        texts = [f"the {word} ice there stop" for word in WORDS[:9]]
        words = [(text, word, text.index(word)) for text in texts for word in ("ice", "there", "stop")]
        items = [{"text": text, "span": (at, at + len(word)), "label": word == "ice", "group": text}
                 for text, word, at in words]
        for _, reader in self.each():
            with mock.patch.object(reader, "span_states", wraps=reader.span_states) as read:
                together = read_handlers.fit_readout(
                    reader, {"items": items, "layers": [1], "probe": "direction"})
            self.assertEqual([item["text"] for item in read.call_args.args[0]], texts)
            apart = self.read_apart(reader, items)
            for got, expected in zip(together["weights"], apart):
                self.assertAlmostEqual(got, expected, places=self.places - 2)

    def read_apart(self, reader, items):
        """The direction of `items`, with every item's text read by itself."""
        import numpy as np
        from wilkes_python_worker import readouts

        vectors = np.array([
            reader.hidden_states([{"text": i["text"], "spans": [i["span"]]}], [1], True)[0]["spans"][0][0][0]
            for i in items])
        held = readouts.split_groups([i["group"] for i in items], readouts.HELD_OUT, 0)
        labels = np.array([i["label"] for i in items])
        return readouts.fit_direction(vectors[~held], labels[~held]).weights.tolist()

    def test_a_cancel_on_stdin_ends_the_request_and_the_next_is_served(self):
        path = self.readers[self.served].model_id
        process = subprocess.Popen(
            [sys.executable, "-m", "wilkes_python_worker"],
            env={**os.environ, "PYTHONPATH": str(WORKER), "HF_HUB_OFFLINE": "1"},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        )
        self.addCleanup(process.stdout.close)
        self.addCleanup(process.kill)
        events = queue.Queue()
        threading.Thread(
            target=lambda: [events.put(json.loads(line)) for line in process.stdout], daemon=True
        ).start()

        def send(value):
            process.stdin.write(json.dumps(value) + "\n")
            process.stdin.flush()

        def request(number, text, op="token_logprobs"):
            return {"mode": "read", "model": str(path), "device": self.device,
                    "ignore_repo_code": False, "engine": {"Read": self.engine},
                    "read": {"id": number, "op": op, "context": "", "text": text,
                             "alternatives": 1, "expect": 0}}

        send(request(1, "the ice"))
        self.assertIn("Read", events.get(timeout=120))
        self.assertIn("Done", events.get(timeout=10))
        # Long enough to still be running when the signal lands.
        send(request(2, " ".join([TEXT] * 5)))
        send({"cancel": True, "request": 2})
        started = time.monotonic()
        self.assertIn("Cancelled", events.get(timeout=30))
        self.assertLess(time.monotonic() - started, 3)
        send(request(3, "the ice"))
        self.assertIn("Read", events.get(timeout=30))
        self.assertIn("Done", events.get(timeout=10))
        process.stdin.close()
        self.assertEqual(process.wait(timeout=10), 0)


@unittest.skipUnless(HAS_LIBRARIES, "needs the packages in crates/worker/requirements.txt")
class TransformersReaderTests(SharedReaderTests, unittest.TestCase):
    engine = "transformers"
    attention_layers = {"full": [0, 1, 2, 3], "hybrid": [1, 3]}

    def test_attention_batches_preserve_span_order_and_padding(self):
        items = [{"text": "the harbour freezes in january", "queries": [(12, 19), (23, 30)],
                  "keys": [(0, 3), (4, 11)]},
                 {"text": "ice stop", "queries": [(4, 8)], "keys": [(0, 3)]}]
        for _, reader in self.each():
            alone = [reader.attention(**item, layers=None) for item in items]
            with mock.patch.object(reader, "_forward", wraps=reader._forward) as forward:
                together = reader.attention_batch(items, None)
            self.assertEqual(forward.call_count, 1)
            for left, right in zip(alone, together, strict=True):
                for a, b in zip(sum(left, []), sum(right, []), strict=True):
                    self.assertAlmostEqual(a, b, places=5)

    def test_attention_is_a_share_of_what_precedes_the_query(self):
        for _, reader in self.each():
            spans = [(0, len(TEXT) // 2), (len(TEXT) // 2, len(TEXT))]
            weights = reader.attention(TEXT, [(len(TEXT) - 9, len(TEXT))], spans, None)
            self.assertAlmostEqual(sum(weights[0]), 1.0, delta=0.05)
            early = reader.attention(TEXT, [(0, 11)], [spans[1]], None)
            self.assertEqual(early[0][0], 0.0)

    def test_attribution_agrees_with_a_small_step_along_the_embeddings(self):
        for _, reader in self.each():
            parts = reader.attribution("the ice there stop", (14, 18), [(0, 3), (4, 7), (8, 13)])
            self.assertEqual(len(parts), 3)
            self.assertTrue(any(abs(p) > 1e-6 for p in parts))

    def test_one_engine_does_not_load_the_others_library(self):
        ran = subprocess.run(
            [sys.executable, "-c", "import sys; sys.path.insert(0, sys.argv[1]);"
             "from wilkes_python_worker import read_handlers;"
             "print([m for m in ('torch', 'mlx', 'transformers') if m in sys.modules])",
             str(WORKER)], capture_output=True, text=True, check=True)
        self.assertEqual(ran.stdout.strip(), "[]")


@unittest.skipUnless(
    HAS_LIBRARIES and importlib.util.find_spec("mlx_lm"), "needs mlx-lm, on Apple silicon"
)
class MlxReaderTests(SharedReaderTests, unittest.TestCase):
    engine = "mlx"
    device = "auto"
    places = 3
    attention_layers = {"full": [], "hybrid": []}

    #: Served in a process of its own, where the patch below does not reach.
    served = "full"

    @classmethod
    def setUpClass(cls):
        # `mlx-lm` lists the type of the published model, which holds this text
        # model as a part, and not the part's own.
        patch = mock.patch.dict("mlx_lm.utils.MODEL_REMAPPING", {"qwen3_5_text": "qwen3_5"})
        patch.start()
        cls.addClassCleanup(patch.stop)
        super().setUpClass()

    def test_the_likeliest_are_found_over_a_vocabulary_of_many_slices(self):
        import mlx.core as mx
        import numpy as np

        from wilkes_python_worker.mlx_reading import MlxReader, TOP_BLOCK

        generator = np.random.default_rng(0)
        for width in (TOP_BLOCK * 7 + 13, TOP_BLOCK * 4, 5):
            rows = generator.standard_normal((6, width)).astype(np.float32)
            count = min(8, width)
            ids, values = MlxReader._likeliest_of(mx.array(rows), 8)
            for line, got_ids, got_values in zip(rows, ids.tolist(), values.tolist()):
                self.assertEqual(sorted(got_ids), sorted(np.argsort(-line)[:count].tolist()))
                self.assertEqual(sorted(got_values), sorted(line[got_ids].tolist()))

    def test_rows_that_open_alike_read_the_opening_once(self):
        opening = " ".join(TEXT.split()[:40])
        items = [{"context": opening + " the ice", "candidates": [" stop", " there are"]},
                 {"context": opening + " the harbour", "candidates": [" freezes in january"]},
                 {"context": opening, "candidates": [" cost", " ferries stop because"]}]
        for _, reader in self.each():
            alone = [reader.continuations([item])[0] for item in items]
            read = []
            forward = reader._forward

            def counted(inputs, cache, rows):
                read.append(inputs.shape[0] * inputs.shape[1])
                return forward(inputs, cache, rows)

            with mock.patch.object(reader, "_forward", side_effect=counted):
                together = reader.continuations(items)
            opened = len(reader.encode(opening)[0])
            every = sum(len(reader.encode(i["context"] + c)[0]) for i in items for c in i["candidates"])
            # The opening once, and what follows it in each of five rows.
            self.assertLess(sum(read), every - 4 * opened + 5 * 4)
            for a, b in zip(sum(alone, []), sum(together, []), strict=True):
                self.assertEqual(a["tokens"], b["tokens"])
                self.assertAlmostEqual(a["logprob"], b["logprob"], places=self.places)

    def test_mlx_scores_independent_contexts_in_one_forward(self):
        items = [{"context": "the ice", "candidates": [" stop", " there"]},
                 {"context": "the harbour freezes", "candidates": [" in january"]},
                 {"context": "", "candidates": ["the cost of ice"]}]
        for _, reader in self.each():
            alone = [reader.continuations([item])[0] for item in items]
            with mock.patch.object(reader, "model", wraps=reader.model) as model:
                together = reader.continuations(items)
            self.assertEqual(model.call_count, 1)
            self.assertEqual(model.call_args.args[0].shape[0], 3)
            for a, b in zip(sum(alone, []), sum(together, []), strict=True):
                self.assertEqual(a["tokens"], b["tokens"])
                self.assertAlmostEqual(a["logprob"], b["logprob"], places=self.places)

    def test_cancel_interrupts_long_mlx_batches_between_chunks(self):
        token = self.reading.cancel_token
        self.addCleanup(token.end)
        for _, reader in self.each():
            token.begin(42)
            original = reader.model

            def stop(inputs, cache):
                self.assertLessEqual(inputs.size, self.reading.CHUNK_TOKENS)
                token.cancel(42)
                return original(inputs, cache=cache)

            with mock.patch.object(reader, "model", side_effect=stop) as model:
                with self.assertRaises(self.reading.Cancelled):
                    reader.continuations([{"context": "", "candidates": [TEXT]}] * 2)
                self.assertEqual(model.call_count, 1)
            token.end()

    def test_what_it_does_not_provide_is_refused(self):
        for _, reader in self.each():
            with self.assertRaises(self.reading.Unsupported):
                reader.attention("the ice", [(0, 3)], [(4, 7)], None)
            with self.assertRaises(self.reading.Unsupported):
                reader.attribution("the ice", (4, 7), [(0, 3)])

    def test_a_model_quantised_as_it_loads_is_smaller_and_says_so(self):
        path = str(Path(self.home.name) / "full")
        whole = self.readers["full"]
        small = self.reading.load_reader("mlx", path, "auto", False, 8)
        self.assertEqual(small.precision(), "8-bit")
        self.assertNotEqual(whole.precision(), "8-bit")
        self.assertLess(small.resident_bytes(), whole.resident_bytes())
        for a, b in zip(self.whole(small, TEXT), self.whole(whole, TEXT), strict=True):
            self.assertAlmostEqual(a, b, delta=0.2)

    def test_it_reads_as_the_other_engine_does(self):
        for kind, reader in self.each():
            other = self.reading.load_reader(
                "transformers", str(Path(self.home.name) / kind), "cpu", False)
            for a, b in zip(self.whole(reader, TEXT), self.whole(other, TEXT), strict=True):
                self.assertAlmostEqual(a, b, places=2)
            item = {"text": TEXT, "spans": [(0, 11)]}
            mine, theirs = (
                r.hidden_states([item], [2], True)[0]["spans"][0][0][0] for r in (reader, other))
            for a, b in zip(mine, theirs):
                self.assertAlmostEqual(a, b, places=2)


@unittest.skipUnless(importlib.util.find_spec("numpy"), "needs numpy")
class ReadoutTests(unittest.TestCase):
    def setUp(self):
        import numpy as np
        from wilkes_python_worker import readouts

        self.np, self.readouts = np, readouts

    def test_auc_counts_ties_as_half(self):
        self.assertEqual(self.readouts.auc([1, 2, 3, 4], [False, False, True, True]), 1.0)
        self.assertEqual(self.readouts.auc([1, 1], [False, True]), 0.5)
        with self.assertRaises(ValueError):
            self.readouts.auc([1, 2], [True, True])

    def test_a_label_the_vectors_do_not_hold_scores_near_chance(self):
        random = self.np.random.default_rng(3)
        vectors = {0: random.normal(size=(200, 64))}
        labels = self.np.arange(200) % 2 == 0
        groups = [str(i // 2) for i in range(200)]
        for kind in ("direction", "probe"):
            fitted = self.readouts.fit_best_layer(kind, vectors, labels, groups, lambda: None)
            score = self.readouts.auc(*held_out(fitted, labels))
            self.assertLess(abs(score - 0.5), 0.2)

    def test_the_layer_that_holds_the_concept_is_chosen(self):
        random = self.np.random.default_rng(4)
        labels = self.np.arange(120) % 2 == 0
        noise, signal = random.normal(size=(120, 64)), random.normal(size=(120, 64))
        signal[labels, 5] += 4
        groups = [str(i // 2) for i in range(120)]
        for kind in ("direction", "probe"):
            fitted = self.readouts.fit_best_layer(
                kind, {3: noise, 7: signal}, labels, groups, lambda: None)
            self.assertEqual(fitted["layer"], 7)
            self.assertGreater(self.readouts.auc(*held_out(fitted, labels)), 0.9)

    def test_a_fit_can_be_stopped_between_any_two_of_its_fits(self):
        vectors = {layer: self.np.random.default_rng(5).normal(size=(40, 8)) for layer in (1, 2)}
        labels = self.np.arange(40) % 2 == 0
        groups = [str(i // 2) for i in range(40)]
        checks = mock.Mock()
        self.readouts.fit_best_layer("probe", vectors, labels, groups, checks)
        self.assertEqual(checks.call_count, 2 * self.readouts.FOLDS + 1)
        with self.assertRaises(KeyboardInterrupt):
            self.readouts.fit_best_layer(
                "probe", vectors, labels, groups, mock.Mock(side_effect=KeyboardInterrupt))

    def test_both_sides_of_a_pair_stay_on_one_side_of_the_split(self):
        groups = [str(i // 2) for i in range(40)]
        held = self.readouts.split_groups(groups, 0.3, 0)
        self.assertTrue(all(held[i] == held[i + 1] for i in range(0, 40, 2)))


if __name__ == "__main__":
    unittest.main()
