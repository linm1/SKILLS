#!/usr/bin/env python3
"""Structural gate for a req-to-spec Markdown spec.

It checks shape only: metadata keys, the ten numbered headings, the test table,
the self-check ledger (one row per required checklist ID), and the hand-off
prompt. It is NOT a domain review: it cannot tell whether a SAS rule, a CDISC
rule or a statistic is right. A human or a domain skill still reviews that.

Usage: python check_spec.py SPEC.md [--checklist PATH] [--json]
Exit codes: 0 pass, 1 fail, 2 usage or IO error. Python 3.8, stdlib only.
"""
import argparse
import json
import re
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple

DEFAULT_CHECKLIST = Path(__file__).resolve().parent.parent / "references" / "edge-case-checklist.md"
META_KEYS = ["Title", "Mode", "Target language", "Runtime & dependencies", "Data boundary"]
LANGUAGES = {"rust": ("Rust", "RS"), "python": ("Python", "PY"), "typescript": ("TypeScript", "TS")}
MODES = {m.lower(): m for m in ("General", "Clinical", "Statistical", "Clinical+Statistical")}
STATUSES = {"handled": "Handled", "patched": "Patched", "n/a": "N/A", "escalated": "Escalated"}
SECTION_WORDS = {
    1: r"problem", 2: r"language", 3: r"architecture", 4: r"input", 5: r"core",
    6: r"data\s+boundary|safety", 7: r"verification", 8: r"assumption",
    9: r"self-?\s?check|ledger", 10: r"hand-?\s?off",
}
SECTION_NAMES = {
    1: "Problem and scope", 2: "Language, runtime and packaging", 3: "Architecture and interface",
    4: "Inputs, outputs and errors", 5: "Core logic and domain rules", 6: "Data boundary and safety",
    7: "Verification plan and test vectors", 8: "Assumptions and escalations",
    9: "Self-check ledger", 10: "Hand-off prompt",
}
TEST_ID = re.compile(r"\bT-\d+\b")
LEDGER_ID = re.compile(r"^[A-Z]{1,2}-\d+$")
CITATION = re.compile(r"§\s*\d+|section\s+\d+|\bT-\d+\b", re.I)
# shortcut: a `<` right after a word character (Vec<String>) is a generic, not a placeholder.
PLACEHOLDER = re.compile(r"\b(?:TBD|TODO|FIXME|XXX)\b|(?<![\w:])<[A-Za-z][^<>=\n]*>")
VERIFY_CMD = re.compile(r"\b(?:pytest|python3? -m unittest|cargo test|npm test|npx vitest|node --test|tsc)\b")
FENCE = re.compile(r"^\s{0,3}(`{3,}|~{3,})")


def step_fence(line: str, fence: Optional[Tuple[str, int]]) -> Tuple[Optional[Tuple[str, int]], bool]:
    """CommonMark-style fence tracking: return (open fence after this line, line is a fence marker)."""
    m = FENCE.match(line)
    if not m:
        return fence, False
    marker = (m.group(1)[0], len(m.group(1)))
    if fence is None:
        return marker, True
    if marker[0] == fence[0] and marker[1] >= fence[1] and not line.strip().strip("`~"):
        return None, True
    return fence, False  # a shorter or different fence inside a block is content


def split_sections(text: str) -> Tuple[str, Dict[int, Tuple[str, str]]]:
    """Return (preamble, {n: (heading title, body)}), ignoring `## ` lines inside code fences."""
    preamble, sections, current = [], {}, None
    fence = None  # (char, length) of the open fence
    for line in text.splitlines():
        fence, m = step_fence(line, fence)
        head = None if fence or m else re.match(r"^##\s+(\d+)\.\s*(.*?)\s*$", line)
        if head:
            current = int(head.group(1))
            sections.setdefault(current, (head.group(2), []))
        elif not fence and not m and re.match(r"^##\s", line):
            current = None
        elif current is None:
            preamble.append(line)
        else:
            sections[current][1].append(line)
    return "\n".join(preamble), {n: (t, "\n".join(b)) for n, (t, b) in sections.items()}


def parse_checklist(text: str) -> Dict[str, List[str]]:
    parts, key = {}, None  # type: Dict[str, List[str]], Optional[str]
    for line in text.splitlines():
        part = re.match(r"^##\s+Part\s+([A-Z]+):", line)
        item = re.match(r"^- \*\*([A-Z]+-\d+)\*\*", line)
        if part:
            key = part.group(1)
            parts[key] = []
        elif item and key:
            parts[key].append(item.group(1))
    return parts


def table_rows(body: str) -> List[List[str]]:
    rows, fence = [], None  # fenced fixtures may contain `|` lines; they are not table rows
    for line in body.splitlines():
        was_open = fence
        fence, marker = step_fence(line, fence)
        if marker or was_open:
            continue
        line = line.strip()
        if line.startswith("|"):
            cells = re.split(r"(?<!\\)\|", line.strip("|"))
            rows.append([c.strip() for c in cells])
    return rows


def outside_fences(body: str) -> str:
    keep, fence = [], None
    for line in body.splitlines():
        was_open = fence
        fence, marker = step_fence(line, fence)
        if not (marker or was_open):
            keep.append(line)
    return "\n".join(keep)


def clean(cell: str) -> str:
    return re.sub(r"[*`_]", "", cell).strip()


def check_metadata(preamble: str, errors: List[str]) -> Tuple[Optional[str], Optional[str]]:
    values = {}
    for key in META_KEYS:
        m = re.search(r"^\s*[-*]\s+\*\*%s:\*\*[ \t]*(.*?)\s*$" % re.escape(key), preamble, re.M)
        if not m or not clean(m.group(1)):
            errors.append("metadata: add a non-empty line `- **%s:** ...` before section 1" % key)
        else:
            values[key] = clean(m.group(1))
    lang = LANGUAGES.get(values.get("Target language", "").lower())
    mode = MODES.get(values.get("Mode", "").lower())
    if "Target language" in values and not lang:
        errors.append("metadata: Target language must be Rust, Python or TypeScript (got '%s')" % values["Target language"])
    if "Mode" in values and not mode:
        errors.append("metadata: Mode must be General, Clinical, Statistical or Clinical+Statistical (got '%s')" % values["Mode"])
    return (lang[1] if lang else None), mode


def check_headings(sections: Dict[int, Tuple[str, str]], errors: List[str]) -> None:
    for n in range(1, 11):
        if n not in sections:
            errors.append("headings: add the heading `## %d. %s`" % (n, SECTION_NAMES[n]))
        elif not re.search(SECTION_WORDS[n], sections[n][0], re.I):
            errors.append("headings: section %d heading '%s' should be about '%s'" % (n, sections[n][0], SECTION_NAMES[n]))


def check_tests(sections: Dict[int, Tuple[str, str]], errors: List[str]) -> set:
    body = sections.get(7, ("", ""))[1]
    ids = {r[0] for r in table_rows(body) if r and re.fullmatch(r"T-\d+", r[0])}
    if not ids and 7 in sections:
        errors.append("section 7: the test table needs at least one row with a Test ID like T-01")
    return ids


def required_ids(parts: Dict[str, List[str]], lang: Optional[str], mode: Optional[str], errors: List[str]) -> List[str]:
    keys = ["A"] + ([lang] if lang else [])
    keys += ["C"] if mode and "clinical" in mode.lower() else []
    keys += ["S"] if mode and "statistical" in mode.lower() else []
    missing = [k for k in keys if k not in parts]
    if missing:
        errors.append("checklist: no 'Part %s' in the checklist file" % ", ".join(missing))
    return [i for k in keys for i in parts.get(k, [])]


def check_ledger_row(row: List[str], test_ids: set, errors: List[str]) -> Optional[str]:
    """Check one ledger row; return its status if valid."""
    rid = row[0]
    if len(row) < 5:
        errors.append("section 9: row %s needs 5 columns (ID, Edge case, Status, Where, Patch or reason)" % rid)
        return None
    status = STATUSES.get(clean(row[2]).lower())
    where, reason = row[3], row[4]
    if not status:
        errors.append("section 9: row %s status '%s' must be Handled, Patched, N/A or Escalated" % (rid, clean(row[2])))
        return None
    cited = TEST_ID.findall(where + " " + reason)
    if status in ("N/A", "Escalated") and not clean(reason).strip("-–— "):
        errors.append("section 9: row %s is %s, so the last column needs a reason or question" % (rid, status))
    if status in ("Handled", "Patched") and not CITATION.search(where):
        errors.append("section 9: row %s is %s, so Where must cite a section (§5) or a test ID (T-01)" % (rid, status))
    if status == "Patched" and not cited:
        errors.append("section 9: row %s is Patched, so it must cite at least one test ID from section 7" % rid)
    for t in sorted(set(cited) - test_ids):
        errors.append("section 9: row %s cites %s, which is not in the section 7 table" % (rid, t))
    return status


def check_ledger(sections, required: List[str], test_ids: set, errors: List[str], known_parts: bool = True) -> List[str]:
    """Check section 9 and return the Escalated IDs. known_parts=False skips 'unknown ID' (bad language/mode)."""
    if 9 not in sections:
        return []
    rows = [r for r in table_rows(sections[9][1]) if r and LEDGER_ID.match(r[0])]
    seen, escalated = {}, []
    for row in rows:
        seen[row[0]] = seen.get(row[0], 0) + 1
        if seen[row[0]] == 1 and row[0] in required:
            if check_ledger_row(row, test_ids, errors) == "Escalated":
                escalated.append(row[0])
    for i in required:
        if i not in seen:
            errors.append("section 9: missing ledger row for %s" % i)
    for i, n in seen.items():
        if n > 1:
            errors.append("section 9: duplicate ledger rows for %s (%d rows, keep one)" % (i, n))
        if known_parts and i not in required:
            errors.append("section 9: unknown ID %s (not required for this mode and language)" % i)
    return escalated


def check_prompt(sections, escalated: List[str], errors: List[str]) -> None:
    if 10 not in sections:
        return
    m = re.search(r"^\s{0,3}(`{3,}|~{3,})[^\n]*\n(.*?)^\s{0,3}\1[`~]*\s*$", sections[10][1], re.S | re.M)
    if not m:
        errors.append("section 10: put the hand-off prompt in one fenced code block")
        return
    block = m.group(2)
    for hit in sorted(set(PLACEHOLDER.findall(block))):
        errors.append("section 10: placeholder '%s' in the prompt; write the concrete value" % hit)
    if not VERIFY_CMD.search(block):
        errors.append("section 10: the prompt needs a verification command (pytest, cargo test, npm test, ...)")
    sec8 = outside_fences(sections.get(8, ("", ""))[1])
    head = re.search(r"^\s*(?:#+\s*)?stop and ask\b.*$", block, re.I | re.M)
    rest = block[head.end():] if head else ""
    nxt = re.search(r"^\s*(?:#+\s*\S|done when\b)", rest, re.I | re.M)
    ask_lines = (rest[:nxt.start()] if nxt else rest).splitlines()
    for i in escalated:
        q = re.search(r"\[ESCALATED\]\s*%s\s*:\s*(.+)" % re.escape(i), sec8)
        if not q:
            errors.append("section 8: add the line `- [ESCALATED] %s: question` for the Escalated ledger row" % i)
        elif not any(re.search(r"(?<![\w-])%s(?![\w-])" % re.escape(i), ln) and q.group(1).strip() in ln
                     for ln in ask_lines):
            errors.append("section 10: copy '%s: question' from section 8 verbatim under 'Stop and ask'" % i)


def validate(text: str, checklist_text: str) -> Tuple[List[str], int]:
    """Return (errors, number of required IDs)."""
    errors = []  # type: List[str]
    preamble, sections = split_sections(text)
    lang, mode = check_metadata(preamble, errors)
    check_headings(sections, errors)
    test_ids = check_tests(sections, errors)
    required = required_ids(parse_checklist(checklist_text), lang, mode, errors)
    escalated = check_ledger(sections, required, test_ids, errors, known_parts=bool(lang and mode))
    check_prompt(sections, escalated, errors)
    if mode and "clinical" in mode.lower() and 6 in sections and "synthetic" not in sections[6][1].lower():
        errors.append("section 6: Clinical mode must say that tests and examples use synthetic data")
    return errors, len(required)


def read(path: str, what: str) -> str:
    try:
        return Path(path).read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError) as exc:
        print("error: cannot read %s %s: %s" % (what, path, exc), file=sys.stderr)
        raise SystemExit(2)


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Structural check of a req-to-spec spec (not a domain review).")
    ap.add_argument("spec", help="path to the spec Markdown file")
    ap.add_argument("--checklist", default=str(DEFAULT_CHECKLIST), help="edge-case checklist file")
    ap.add_argument("--json", action="store_true", help="print the result as JSON on stdout")
    args = ap.parse_args(argv)
    try:
        errors, n_required = validate(read(args.spec, "spec"), read(args.checklist, "checklist"))
    except SystemExit as exc:
        return int(exc.code)
    if args.json:
        print(json.dumps({"ok": not errors, "errors": errors, "required_ids": n_required}, indent=2))
    elif errors:
        print("\n".join("FAIL: " + e for e in errors), file=sys.stderr)
        print("%d problem(s) in %s" % (len(errors), args.spec), file=sys.stderr)
    else:
        print("OK: %s passes the structural check (%d ledger IDs)" % (args.spec, n_required))
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
