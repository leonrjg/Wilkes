"""What the upgrade check reports. Run with unittest discovery."""

from pathlib import Path
import sqlite3
import tempfile
import unittest

import release_upgrade_check as check


def answer(body, status=200):
    return {"status": status, "body": body}


def findings(old, new, control=frozenset(), **options):
    return {f.id: f for f in check.compare(old, new, control, **options)}


class CompareTests(unittest.TestCase):
    def test_same_data_has_no_findings(self):
        state = {"tags": answer([{"id": "a", "name": "A"}])}
        self.assertEqual(findings(state, state), {})

    def test_a_lost_setting_is_breaking(self):
        found = findings({"settings": answer({"dock": "Left"})}, {"settings": answer({})})
        self.assertEqual(found["settings: body.dock removed"].severity, "breaking")
        self.assertIn('"Left"', found["settings: body.dock removed"].examples[0])

    def test_lost_items_are_one_finding_whatever_their_order(self):
        old = [{"id": str(n), "name": "x"} for n in range(5)]
        found = findings({"tags": answer(old)}, {"tags": answer([old[4], old[0]])})
        self.assertEqual({name: f.count for name, f in found.items()}, {"tags: body[*] removed": 3})

    def test_an_answer_that_now_fails_is_breaking(self):
        broken = {name: answer("schema 7 is too new", 500) for name in ("tags", "workspace 1: files", "workspace 2: files")}
        found = findings({name: answer([]) for name in broken}, broken)
        self.assertEqual(list(found), ["fails: schema # is too new"])
        self.assertEqual(found["fails: schema # is too new"].severity, "breaking")
        self.assertEqual(sorted(found["fails: schema # is too new"].examples), ["files", "tags"])

    def test_an_answer_that_failed_before_too_is_still_reported(self):
        found = findings({"tags": answer("a", 500)}, {"tags": answer("b", 500)})
        self.assertEqual([f.severity for f in found.values()], ["failing"])
        self.assertIn("**1 to evaluate**", check.render("t", [], list(found.values()), {}))

    def test_a_new_failure_is_not_hidden_by_an_old_one_with_the_same_error(self):
        for first, second in (("a", "b"), ("b", "a")):
            found = findings({first: answer("x", 500), second: answer([])}, {"a": answer("x", 500), "b": answer("x", 500)})
            self.assertEqual([f.severity for f in found.values()], ["breaking"])

    def test_an_answer_that_works_again_is_no_loss(self):
        found = findings({"tags": answer("a", 500)}, {"tags": answer(None)})
        self.assertEqual([f.severity for f in found.values()], ["added"])

    def test_a_value_that_becomes_null_is_lost(self):
        found = findings({"s": answer({"a": 1, "b": None})}, {"s": answer({"a": None, "b": 1})})
        self.assertEqual({name: f.severity for name, f in found.items()},
                         {"s: body.a removed": "breaking", "s: body.b added": "added"})

    def test_additions_are_not_breaking(self):
        found = findings({"settings": answer({})}, {"settings": answer({"new": 1})})
        self.assertEqual([f.severity for f in found.values()], ["added"])

    def test_what_a_restart_changes_is_left_out(self):
        first, second, new = ({"s": answer({"at": at, "kept": kept})} for at, kept in ((1, 1), (2, 1), (3, 2)))
        self.assertEqual(list(findings(second, new, check.changed_paths(first, second))), ["s: body.kept changed"])

    def test_fewer_rows_are_breaking_and_more_are_not(self):
        def rows(count):
            return {"databases": {"a.db": {"tables": {"tags": {"rows": count}}}}}
        self.assertEqual([f.severity for f in findings(rows(2), rows(1)).values()], ["breaking"])
        self.assertEqual([f.severity for f in findings(rows(1), rows(2)).values()], ["added"])

    def test_a_real_librarys_values_stay_out_of_the_report(self):
        found = findings({"b": answer([{"id": "secret-id", "quote": "secret"}, {"id": "2", "quote": "x"}])},
                         {"b": answer([{"id": "secret-id", "quote": "other"}])}, private=True)
        self.assertNotIn("secret", str(found))
        self.assertEqual(len(found), 2)

    def test_a_finding_has_one_name_across_workspaces_and_runs(self):
        folder = "workspaces/0bad9539-3bc0-45da-a628-23397a01a900"
        found = findings({"workspace 1: tags": answer({"a": 1}), "workspace 2: tags": answer({"a": 1}), "files": {folder: 1}},
                         {"workspace 1: tags": answer({}), "workspace 2: tags": answer({}), "files": {}})
        self.assertEqual({name: f.count for name, f in found.items()},
                         {"tags: body.a removed": 2, "files: workspaces/* removed": 1})

    def test_going_back_reports_losses_only(self):
        found = findings({"s": answer({"a": 1})}, {"s": answer({"b": 1})}, rollback=True)
        self.assertEqual([f.severity for f in found.values()], ["rollback"])


class ReportTests(unittest.TestCase):
    finding = check.Finding("settings: dock removed", "breaking", "`dock` removed", ["was 1"], 1)

    def verdicts(self, text):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "1.0.0.toml"
            path.write_text(text)
            return check.load_verdicts(path)

    def test_an_evaluated_finding_shows_its_verdict(self):
        verdicts = self.verdicts('[[finding]]\nid = "settings: dock removed"\nverdict = "expected"\nreason = "Dropped"\n')
        report = check.render("t", [], [self.finding], verdicts)
        self.assertIn("**0 to evaluate**, 1 evaluated", report)
        self.assertIn("**expected**: Dropped", report)

    def test_an_unevaluated_finding_says_so(self):
        self.assertIn("not evaluated: id `settings: dock removed`", check.render("t", [], [self.finding], {}))

    def test_a_verdict_without_its_finding_is_listed(self):
        verdicts = self.verdicts('[[finding]]\nid = "gone"\nverdict = "fix"\nreason = "r"\n')
        self.assertIn("no longer found", check.render("t", [], [], verdicts))

    def test_a_verdict_needs_a_reason(self):
        with self.assertRaisesRegex(check.CheckFailed, "reason"):
            self.verdicts('[[finding]]\nid = "a"\nverdict = "fix"\n')


class SourceTests(unittest.TestCase):
    def test_previous_release_is_the_highest_stable_tag(self):
        tags = ["v0.9.5", "docker-v1.0.10", "v1.0.9", "v1.1.0-rc.1", "nightly"]
        self.assertEqual(check.previous_release(tags, lambda tag: True), "docker-v1.0.10")
        self.assertEqual(check.previous_release(tags, lambda tag: "10" not in tag), "v1.0.9")
        with self.assertRaises(check.CheckFailed):
            check.previous_release(["nightly"], lambda tag: True)

    def test_enum_values_are_read_from_the_refusal(self):
        self.assertEqual(check.variants("unknown variant `x`, expected one of `Left`, `Right` at line 1"), ["Left", "Right"])
        self.assertEqual(check.variants("unknown variant `x`, expected `A` or `B`"), ["A", "B"])
        self.assertEqual(check.variants("disk full"), [])

    def test_inventory_counts_rows_and_reads_schema_versions(self):
        with tempfile.TemporaryDirectory() as folder:
            connection = sqlite3.connect(Path(folder) / "a.db")
            connection.executescript("CREATE TABLE meta(key, value); INSERT INTO meta VALUES('schema_version', '3');"
                                     "INSERT INTO meta VALUES('secret', 'x');")
            connection.close()
            found = check.inventory(Path(folder))
        self.assertEqual(found["databases"]["a.db"]["meta"], {"schema_version": "3"})
        self.assertEqual(found["databases"]["a.db"]["tables"]["meta"]["rows"], 2)
        self.assertEqual(found["files"], {".": {"a.db": "present"}})

    def test_log_lines_match_across_runs(self):
        with tempfile.TemporaryDirectory() as folder:
            logs = []
            for number, text in enumerate(("\x1b[33m WARN\x1b[0m took 12 ms", "2026 WARN took 9.5 ms\nINFO fine")):
                logs.append(Path(folder) / str(number))
                logs[-1].write_text(text)
            self.assertEqual(check.complaints(logs[0]), check.complaints(logs[1]))


if __name__ == "__main__":
    unittest.main()
