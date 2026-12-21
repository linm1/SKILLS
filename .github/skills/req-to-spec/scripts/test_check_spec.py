"""Tests for check_spec.py. Run: python -m unittest discover -s <this folder> -p "test_*.py"."""
import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

import check_spec

HERE = Path(__file__).resolve().parent
CHECKLIST = HERE.parent / "references" / "edge-case-checklist.md"
HEADINGS = [
    "1. Problem and scope", "2. Language, runtime and packaging",
    "3. Architecture and interface", "4. Inputs, outputs and errors",
    "5. Core logic and domain rules", "6. Data boundary and safety",
    "7. Verification plan and test vectors", "8. Assumptions and escalations",
    "9. Self-check ledger", "10. Hand-off prompt",
]
LANG_PART = {"Python": "PY", "Rust": "RS", "TypeScript": "TS"}
CMD = {"Python": "python -m unittest", "Rust": "cargo test", "TypeScript": "npm test"}


def required_ids(mode, lang):
    parts = check_spec.parse_checklist(CHECKLIST.read_text(encoding="utf-8"))
    keys = ["A", LANG_PART[lang]]
    keys += ["C"] if "Clinical" in mode else []
    keys += ["S"] if "Statistical" in mode else []
    return [i for k in keys for i in parts[k]]


def build(mode="General", lang="Python", overrides=None, drop=(), dup=(), prompt=None,
          sec6="Synthetic data only.", lang_value=None, skip_heading=None, tests=("T-01", "T-02")):
    """Return a valid spec; keyword arguments break one thing at a time."""
    overrides = overrides or {}
    rows = []
    for i in required_ids(mode, lang):
        status, where, reason = overrides.get(i, ("Handled", "§5, T-01", ""))
        row = "| %s | edge case | %s | %s | %s |" % (i, status, where, reason)
        rows += [] if i in drop else [row] * (2 if i in dup else 1)
    escalated = [i for i, v in overrides.items() if v[0] == "Escalated"]
    if prompt is None:
        prompt = "Build it.\nStop and ask:\n%s\nDone when:\n%s" % ("\n".join("%s: which default?" % i for i in escalated), CMD[lang])
    body = {
        8: "\n".join("- [ESCALATED] %s: which default?" % i for i in escalated) or "- [ASSUMED] none",
        6: sec6,
        7: "| Test ID | Scenario | Exact input | Expected output / exit code | Checklist IDs |\n|---|---|---|---|---|\n"
           + "\n".join("| %s | s | `x` | `y`, exit 0 | A-01 |" % t for t in tests),
        9: "| ID | Edge case | Status | Where (section / test) | Patch or reason |\n|---|---|---|---|---|\n"
           + "\n".join(rows),
        10: "```text\n%s\n```" % prompt,
    }
    out = ["# T", "", "- **Title:** t", "- **Mode:** %s" % mode,
           "- **Target language:** %s" % (lang_value or lang),
           "- **Runtime & dependencies:** stdlib", "- **Data boundary:** synthetic only", ""]
    for h in HEADINGS:
        if h != skip_heading:
            out += ["## " + h, "", body.get(int(h.split(".")[0]), "text"), ""]
    return "\n".join(out)


class CheckSpecTests(unittest.TestCase):
    def errors(self, text):
        errs, _ = check_spec.validate(text, CHECKLIST.read_text(encoding="utf-8"))
        return errs

    def assertFails(self, text, fragment):
        errs = self.errors(text)
        self.assertTrue(any(fragment in e for e in errs), "%r not in %r" % (fragment, errs))

    def test_checklist_parts_parse(self):
        parts = check_spec.parse_checklist(CHECKLIST.read_text(encoding="utf-8"))
        self.assertEqual(sorted(parts), ["A", "C", "PY", "RS", "S", "TS"])
        all_ids = [i for ids in parts.values() for i in ids]
        self.assertEqual(len(all_ids), len(set(all_ids)))
        self.assertGreaterEqual(len(parts["C"]), 20)

    def test_valid_general_python(self):
        self.assertEqual(self.errors(build()), [])

    def test_valid_clinical_statistical_typescript(self):
        spec = build("Clinical+Statistical", "TypeScript")
        self.assertEqual(self.errors(spec), [])
        self.assertIn("C-01", spec)
        self.assertIn("S-01", spec)
        self.assertIn("TS-01", spec)
        self.assertNotIn("PY-01", spec)

    def test_missing_ledger_id(self):
        self.assertFails(build(drop={"A-03"}), "A-03")

    def test_duplicate_ledger_id(self):
        self.assertFails(build(dup={"A-04"}), "duplicate")

    def test_unknown_ledger_id(self):
        self.assertFails(build("General", "Python").replace("| A-02 |", "| C-01 | x | Handled | §5 | |\n| A-02 |", 1), "C-01")

    def test_bad_status(self):
        self.assertFails(build(overrides={"A-01": ("Done", "§5", "")}), "status")

    def test_patched_needs_test_id(self):
        self.assertFails(build(overrides={"A-01": ("Patched", "§5", "added")}), "Patched")

    def test_cited_test_missing(self):
        self.assertFails(build(overrides={"A-01": ("Handled", "T-09", "")}), "T-09")

    def test_na_needs_reason(self):
        self.assertFails(build(overrides={"A-01": ("N/A", "", "")}), "A-01")

    def test_handled_needs_citation(self):
        self.assertFails(build(overrides={"A-01": ("Handled", "somewhere", "")}), "A-01")

    def test_placeholder_in_prompt(self):
        for bad in ("TBD later", "fill <slug> here", "see TODO"):
            self.assertFails(build(prompt="pytest\n" + bad), "placeholder")

    def test_less_than_five_is_not_placeholder(self):
        spec = build(prompt="pytest\nShow <5 for small cells; require a <= b; Vec<String> is fine.")
        self.assertEqual(self.errors(spec), [])

    def test_prompt_needs_verification_command(self):
        self.assertFails(build(prompt="Just build it."), "verification command")

    def test_escalated_id_absent_from_prompt(self):
        spec = build(overrides={"A-02": ("Escalated", "", "which encoding?")}, prompt="pytest\nnothing here")
        self.assertFails(spec, "A-02")

    def test_escalated_id_in_prompt_passes(self):
        spec = build(overrides={"A-02": ("Escalated", "", "which encoding?")})
        self.assertEqual(self.errors(spec), [])

    def test_escalated_question_must_match_section8(self):
        spec = build(overrides={"A-02": ("Escalated", "", "which encoding?")},
                     prompt="Stop and ask:\nA-02: something else\npytest")
        self.assertFails(spec, "verbatim")

    def test_pipe_lines_inside_fence_are_not_test_rows(self):
        spec = build(tests=("T-01",)).replace("## 8.", "```text\n| T-09 | fake |\n```\n\n## 8.", 1)
        spec = spec.replace("| A-01 | edge case | Handled | §5, T-01 |", "| A-01 | edge case | Handled | §5, T-09 |")
        self.assertFails(spec, "T-09")

    def test_escalated_must_be_under_stop_and_ask_heading(self):
        spec = build(overrides={"A-02": ("Escalated", "", "q")},
                     prompt="If unsure, stop and ask.\nA-02: which default?\nStop and ask:\nNone\npytest")
        self.assertFails(spec, "verbatim")

    def test_shorter_fence_inside_longer_fence_stays_content(self):
        fixture = "````text\n```\n| T-09 | fake |\n````\n\n## 8."
        spec = build(tests=("T-01",)).replace("## 8.", fixture, 1)
        spec = spec.replace("| A-01 | edge case | Handled | §5, T-01 |", "| A-01 | edge case | Handled | §5, T-09 |")
        self.assertFails(spec, "T-09")

    def test_clinical_needs_synthetic_in_section6(self):
        self.assertFails(build("Clinical", "Python", sec6="Reads files."), "synthetic")

    def test_bad_language(self):
        self.assertFails(build(lang_value="Go"), "Target language")

    def test_bad_language_does_not_cascade_unknown_ids(self):
        errors, _ = check_spec.validate(build(lang_value="Python 3.8"), CHECKLIST.read_text(encoding="utf-8"))
        self.assertTrue(any("Target language" in e for e in errors), errors)
        self.assertFalse(any("unknown ID" in e for e in errors), errors)

    def test_missing_section(self):
        self.assertFails(build(skip_heading="5. Core logic and domain rules"), "5.")

    def test_no_test_rows(self):
        self.assertFails(build(tests=()), "T-01")


class CliTests(unittest.TestCase):
    def run_main(self, argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = check_spec.main(argv)
        return code, out.getvalue(), err.getvalue()

    def write(self, text):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        p = Path(d.name) / "spec.md"
        p.write_text(text, encoding="utf-8")
        return str(p)

    def test_exit_0_and_json_shape(self):
        code, out, _ = self.run_main([self.write(build()), "--json"])
        data = json.loads(out)
        self.assertEqual(code, 0)
        self.assertEqual(sorted(data), ["errors", "ok", "required_ids"])
        self.assertTrue(data["ok"])
        self.assertEqual(data["required_ids"], len(required_ids("General", "Python")))

    def test_exit_1_on_failure(self):
        code, out, _ = self.run_main([self.write(build(drop={"A-01"})), "--json"])
        self.assertEqual(code, 1)
        self.assertFalse(json.loads(out)["ok"])

    def test_exit_2_missing_file(self):
        code, _, err = self.run_main(["no-such-file.md"])
        self.assertEqual(code, 2)
        self.assertIn("no-such-file.md", err)

    def test_exit_2_missing_checklist(self):
        code, _, _ = self.run_main([self.write(build()), "--checklist", "no-such-checklist.md"])
        self.assertEqual(code, 2)


class ExamplesTests(unittest.TestCase):
    def test_every_example_passes(self):
        folder = HERE.parent / "examples"
        paths = sorted(folder.glob("*.md"))
        self.assertGreaterEqual(len(paths), 2, "examples/ must hold the clinical and the general worked example")
        for path in paths:
            with self.subTest(example=path.name):
                text = path.read_text(encoding="utf-8")
                errs, _ = check_spec.validate(text, CHECKLIST.read_text(encoding="utf-8"))
                self.assertEqual(errs, [])


if __name__ == "__main__":
    unittest.main()
