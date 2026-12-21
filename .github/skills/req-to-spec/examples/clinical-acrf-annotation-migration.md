# acrf-migrate: carry SDTM annotations from an old aCRF to a new CRF version

- **Title:** Command-line tool that copies every annotation in an exported old annotated CRF (XFDF) onto the pages of the new CRF version, using a human-supplied page crosswalk, and reports what could not be migrated.
- **Mode:** Clinical
- **Target language:** Python
- **Runtime & dependencies:** Python 3.8 or newer, Windows or Linux, standard library only (xml.etree.ElementTree, csv, argparse, pathlib, re, os, unittest).
- **Data boundary:** Requirement text, the old aCRF's exported annotations and a page crosswalk file; tests use synthetic fixtures only; no subject-level data.

## 1. Problem and scope

A clinical QC programmer must move every SDTM annotation (variable mappings, domain labels, controlled terminology notes) that was placed by hand on the old annotated CRF (aCRF) onto the new CRF when a study moves to a new CRF version. Doing this by hand is slow, and a dropped annotation goes unnoticed until review. The tool copies each annotation to its new page, never drops one silently, and writes a report that lists every annotation with a status. This spec covers the first slice only: page-level migration of annotations exported as XFDF.

In scope:

- Read the old aCRF annotations from one XFDF file.
- Read a page crosswalk CSV (old page to new page, with a change status).
- Write a new XFDF file with the annotations on their new pages.
- Write a report CSV with one row per annotation.
- Classify each annotation as DOMAIN, VARIABLE, CT or OTHER for the report only.

Non-goals (next slices, in this order):

1. Reading and writing the PDF directly (needs a third-party PDF library; the human exports and imports XFDF in Acrobat instead).
2. Finding the new position of a field on a moved page (the tool keeps the rectangle unchanged).
3. Listing new CRF fields that have no annotation yet.
4. Checking controlled terminology notes against a CT package version.
5. Updating the aCRF page references in define.xml.
6. Rewriting annotation text.

## 2. Language, runtime and packaging

Python is chosen because the work is XML and CSV handling with no third-party package needed (SKILL language rule: tabular, clinical, aCRF). Runner-up: Rust, only if a single binary with no Python install is needed later.

- Minimum version: Python 3.8. No `X | None` syntax, no `list[str]` generics, no `match`.
- Folder layout, all new, under `acrf-migrate/`:
  - `acrf_migrate/__init__.py`
  - `acrf_migrate/__main__.py` (calls `cli.main`)
  - `acrf_migrate/cli.py`
  - `acrf_migrate/xfdf.py`
  - `acrf_migrate/crosswalk.py`
  - `acrf_migrate/classify.py`
  - `acrf_migrate/migrate.py`
  - `acrf_migrate/safe_write.py`
  - `tests/test_migrate.py` (plus `tests/test_cli.py` and one test file per other module)
- Setup: `python --version` (must print 3.8 or newer; nothing to install).
- Build or run: `python -m acrf_migrate --old old.xfdf --crosswalk crosswalk.csv --out-xfdf new.xfdf --out-report report.csv`
- Test: `python -m unittest discover -s tests -p "test_*.py"` (run from the `acrf-migrate/` folder).

## 3. Architecture and interface

| Module | Owns |
|---|---|
| `cli.py` | Argument parsing, exit codes, stdout summary line, stderr messages |
| `xfdf.py` | Read the old XFDF into memory, validate it, write the new XFDF |
| `crosswalk.py` | Read and validate the crosswalk CSV |
| `classify.py` | Text to kind (DOMAIN, VARIABLE, CT, OTHER) |
| `migrate.py` | Decide the status and new page of each annotation |
| `safe_write.py` | Check outputs, write temp files, publish each with a hard link that fails if the target exists |

Data flow:

1. `cli` parses arguments and checks both output paths.
2. `crosswalk` reads the CSV into a dict keyed by old page.
3. `xfdf` reads the old file and returns the annotation elements in document order.
4. `migrate` returns one `Decision` per annotation.
5. `xfdf` builds the new tree from the migrated annotations; `cli` builds the report rows.
6. `safe_write` writes both outputs.

Public interface (signatures only):

- `parse_crosswalk(path: Path) -> Dict[int, CrosswalkRow]` raises `InputError`.
- `load_xfdf(path: Path) -> LoadedXfdf` raises `InputError` or `IoProblem`.
- `classify(text: str) -> str`
- `decide(page0: int, crosswalk: Dict[int, CrosswalkRow]) -> Decision`
- `write_outputs(xfdf_bytes: bytes, report_bytes: bytes, xfdf_path: Path, report_path: Path) -> None` raises `IoProblem`.
- `main(argv: Optional[List[str]] = None) -> int`

`InputError` maps to exit 3. `IoProblem` maps to exit 2. Rules for all modules: no mutable default arguments; no `print` outside `cli.py`. The whole old XFDF is loaded into memory. Largest expected input: 20 MB (about 25,000 annotations). Larger input is out of scope and gets no special handling.

## 4. Inputs, outputs and errors

Arguments (all four are required):

| Name | Type | Default | Meaning |
|---|---|---|---|
| `--old` | path | none | Old aCRF annotations, XFDF file |
| `--crosswalk` | path | none | Page crosswalk CSV |
| `--out-xfdf` | path | none | New XFDF file to create |
| `--out-report` | path | none | Report CSV to create |

Paths: use `pathlib.Path`. Relative paths resolve against the current working directory. Both `/` and `\` work on Windows. Spaces in paths are allowed. The tool never writes to a path that already exists, on any file system (the check uses `Path.exists`, which follows the file system's case rules).

Input encodings and line endings:

- Old XFDF: the XML parser reads the encoding from the XML declaration. A UTF-8 byte order mark is accepted. LF and CRLF are both accepted.
- Crosswalk CSV: UTF-8, with or without a byte order mark; LF and CRLF are both accepted.
- Output files: UTF-8 without a byte order mark, LF line endings.

Crosswalk CSV schema (header row required, exactly these three names in this order):

| Field | Type | Required | Allowed values |
|---|---|---|---|
| `old_page` | integer, 1 or more | yes | page number in the old CRF; 1 is the first page; unique per file |
| `new_page` | integer, 1 or more, or empty | by status | see the status rules below |
| `status` | text | yes | `SAME`, `MOVED`, `CHANGED`, `REMOVED` |

Status rules for a row:

| status | new_page |
|---|---|
| SAME | must equal old_page |
| MOVED | required |
| CHANGED | required (the page content changed; a human must review) |
| REMOVED | must be empty |

Old XFDF schema (the parts the tool reads):

| Item | Rule |
|---|---|
| Root element | `xfdf` in the namespace `http://ns.adobe.com/xfdf/` |
| `annots` child of the root | required; each child element of `annots` is one annotation |
| `page` attribute on each annotation | required; integer 0 or more; 0 is the first page (XFDF counts from 0) |
| `name` attribute | optional; copied as text to the report; may be empty or repeated |
| `contents` child element | optional; its text is the annotation text; first one wins; missing means empty text |
| Every other attribute, child and other root child | copied to the new XFDF unchanged |
| `DOCTYPE` declaration | not allowed |

Report CSV schema (header row, then one row per annotation in document order):

| Field | Meaning |
|---|---|
| `seq` | 1-based position of the annotation in the old file |
| `name` | the `name` attribute, or empty |
| `kind` | DOMAIN, VARIABLE, CT or OTHER |
| `old_page` | old page, 1-based |
| `new_page` | new page, 1-based; empty for REMOVED and UNMAPPED |
| `status` | MIGRATED, REVIEW, REMOVED or UNMAPPED |
| `text` | the annotation text |

Streams: stdout gets exactly one line on success or exit 1: `migrated=N review=N removed=N unmapped=N`. All errors and warnings go to stderr, one line each, starting with `error: ` or `warning: `.

Exit codes:

| Code | Meaning | Message to stderr |
|---|---|---|
| 0 | Every annotation is MIGRATED or REVIEW | none |
| 1 | At least one annotation is REMOVED or UNMAPPED; both output files are still written | `warning: N annotation(s) not migrated; see report` |
| 2 | Usage error, unreadable input, output already exists, or output folder missing or not writable | `error: ` plus the reason |
| 3 | Input content is invalid (bad XML, bad crosswalk, no annotations) | `error: ` plus the reason and, for crosswalk rows, the line number |

## 5. Core logic and domain rules

Processing order:

1. Check both output paths and their folders (exit 2 on failure). Write nothing yet.
2. Read and validate the crosswalk (exit 3 on failure).
3. Read and validate the old XFDF (exit 2 or 3 on failure).
4. Decide each annotation, build the report rows and the new tree.
5. Write both outputs (see the write rule at the end of this section).
6. Print the stdout line and exit.

Decision table (page0 is the annotation's `page` attribute; old_page is page0 + 1):

| Crosswalk row for old_page | status | new `page` attribute | new_page in report |
|---|---|---|---|
| none | UNMAPPED | annotation not written | empty |
| SAME | MIGRATED | page0 unchanged | old_page |
| MOVED | REVIEW | new_page - 1 | new_page |
| CHANGED | REVIEW | new_page - 1 | new_page |
| REMOVED | REMOVED | annotation not written | empty |

Other rules:

- The rectangle and every other attribute are never changed. A REVIEW annotation may sit at the wrong position on the new page; a human checks it.
- Annotation text is never changed and never compared with the new CRF.
- Order: the new XFDF and the report keep the document order of the old file. No sorting, so two runs give byte-identical output.
- Duplicate `old_page` in the crosswalk: exit 3, message names the line of the second occurrence.
- Duplicate or empty annotation `name` values are allowed; `seq` is the key.
- Every annotation is processed the same way, whatever its element type. Only the report column `kind` depends on the text.
- Root children other than `annots` are copied unchanged, except `f` and `ids`, which point at the old PDF and are dropped so the XFDF is not imported into the old CRF. The new `annots` element holds only the annotations whose status is MIGRATED or REVIEW. The new file uses the default namespace (no `ns0:` prefixes).

Kind classification (applied to the stripped text; first match wins; full-string match; case-sensitive):

| Order | Kind | Pattern (Python regular expression) |
|---|---|---|
| 1 | CT | `CT\s*:.*` |
| 2 | DOMAIN | `[A-Z][A-Z0-9]\s*(=.*)?` |
| 3 | VARIABLE | `[A-Z][A-Z0-9_]{2,7}(\s*=.*)?` |
| 4 | OTHER | anything else, including empty text |

The kind never changes the status. A wrong kind only changes one report column.

Output write rule: build both outputs in memory. Write each to a new temp file created with `tempfile.mkstemp` in the target folder (never a fixed name, so no existing file is touched). Publish each with `os.link(temp, target)`, which fails if the target exists at that moment, then delete the temp file. If any step fails, delete the temp files and any target this run already created, then exit 2. No existing file is ever replaced, even one that appears during the run. Both output folders must be on a file system with hard links (NTFS, ext4, APFS); on exFAT or FAT32 `os.link` fails and the run exits 2 with the message `output folder does not support hard links; choose an NTFS or ext4 folder`.

## 6. Data boundary and safety

- Reads: the old XFDF, the crosswalk CSV. Writes: the two output files in folders the user names. Nothing else is read or written; no network, no environment variables, no secrets.
- Annotation text can contain study-specific wording. The tool treats it as text and never executes or fetches anything from it. DOCTYPE declarations are rejected before parsing, so XML entity tricks cannot run.
- Tests and examples use synthetic data only: made-up annotation texts and file names as in section 7. No real CRF, no subject-level data.
- Destructive actions: none. The tool never deletes, moves or overwrites a user file. It refuses to write when an output exists.

## 7. Verification plan and test vectors

Tier: every test below is tier 2 (synthetic data), run by the agent alone. Tier 3 (the real exported XFDF of a study, run by the human) is pending and outside this spec.

XFDF fixtures share this wrapper; the lines listed are the children of the `annots` element (F-03, F-04 and F-05 are given in full):

```text
<?xml version="1.0" encoding="UTF-8"?>
<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve"><annots>
(children here)
</annots></xfdf>
```

F-01 children:

```text
<freetext page="0" rect="10,700,120,720" name="a1"><contents>LB</contents></freetext>
<freetext page="0" rect="10,650,120,670" name="a2"><contents>LBORRES</contents></freetext>
<freetext page="0" rect="10,600,120,620" name="a3"><contents>CT: NY</contents></freetext>
```

F-02 children:

```text
<freetext page="0" rect="10,700,120,720" name="b1"><contents>DM</contents></freetext>
<freetext page="1" rect="10,700,120,720" name="b2"><contents>AEDECOD</contents></freetext>
```

F-03: the wrapper with no children (an empty `annots` element).

F-04, the whole file (truncated, not well-formed):

```text
<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
```

F-05, the whole file:

```text
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xfdf [<!ENTITY e "x">]>
<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots><freetext page="0" name="e1"><contents>&e;</contents></freetext></annots></xfdf>
```

F-06 children:

```text
<freetext page="0" name="d1"><contents>LB = Laboratory Test Results</contents></freetext>
<freetext page="0" name="d2"><contents>LBTESTCD = HGB</contents></freetext>
<freetext page="0" name="d3"><contents>CT: NY</contents></freetext>
<freetext page="0" name="d4"><contents>see page 3</contents></freetext>
<freetext page="0" name="d5"><contents></contents></freetext>
```

F-07 children (second annotation has no page):

```text
<freetext page="0" name="g1"><contents>DM</contents></freetext>
<freetext name="g2"><contents>AE</contents></freetext>
```

F-08 children:

```text
<freetext page="-1" name="h1"><contents>DM</contents></freetext>
```

F-09 children (page order is reversed on purpose):

```text
<freetext page="1" name="c1"><contents>AEDECOD</contents></freetext>
<freetext page="0" name="c2"><contents>DM</contents></freetext>
```

Crosswalk fixtures (all start with the header line `old_page,new_page,status`; only the data lines follow):

| Fixture | Data lines |
|---|---|
| CW-01 | `1,1,SAME` |
| CW-02 | `1,3,MOVED` |
| CW-03 | `1,1,SAME` then `2,,REMOVED` |
| CW-04 | `1,1,SAME` then `1,2,MOVED` |
| CW-05 | `1,1,KEEP` |
| CW-06 | the bytes of CW-01 with a UTF-8 byte order mark at the start and CRLF line endings |
| CW-07 | `1,1,CHANGED` |
| CW-08 | `1,,MOVED` |
| CW-09 | `1,2,SAME` |
| CW-10 | `1,1,SAME` then `2,2,SAME` |

Test vectors. File names are relative to an empty temp folder; every command is `python -m acrf_migrate --old old.xfdf --crosswalk cw.csv --out-xfdf new.xfdf --out-report report.csv` unless the input column says otherwise.

| Test ID | Scenario | Exact input | Expected output / exit code | Checklist IDs |
|---|---|---|---|---|
| T-01 | Normal case, all pages unchanged | old = F-01, cw = CW-01 | stdout `migrated=3 review=0 removed=0 unmapped=0`; new.xfdf has the same 3 elements, same order, same attributes as F-01 (compared after XML parsing); report.csv is exactly `seq,name,kind,old_page,new_page,status,text` then `1,a1,DOMAIN,1,1,MIGRATED,LB` then `2,a2,VARIABLE,1,1,MIGRATED,LBORRES` then `3,a3,CT,1,1,MIGRATED,CT: NY`; exit 0 | A-05, A-12, A-13 |
| T-02 | Page moved: review needed | old = F-01, cw = CW-02 | stdout `migrated=0 review=3 removed=0 unmapped=0`; all 3 elements have `page="2"` and unchanged `rect`; report rows end `,1,3,REVIEW,...`; exit 0 | A-13, C-17 |
| T-03 | Page removed in the new CRF | old = F-02, cw = CW-03 | stdout `migrated=1 review=0 removed=1 unmapped=0`; stderr `warning: 1 annotation(s) not migrated; see report`; new.xfdf holds only b1; report has `2,b2,VARIABLE,2,,REMOVED,AEDECOD`; exit 1 | A-13 |
| T-04 | Page missing from the crosswalk | old = F-02, cw = CW-01 | stdout `migrated=1 review=0 removed=0 unmapped=1`; stderr `warning: 1 annotation(s) not migrated; see report`; report has `2,b2,VARIABLE,2,,UNMAPPED,AEDECOD`; exit 1 | A-13 |
| T-05 | Empty input: no annotations | old = F-03, cw = CW-01 | stderr `error: old XFDF has no annotations`; no output file created; exit 3 | A-01 |
| T-06 | Output already exists | old = F-01, cw = CW-01; new.xfdf already holds the text `keep` | stderr `error: output exists: new.xfdf`; new.xfdf still holds `keep`; report.csv not created; exit 2 | A-06, A-11 |
| T-07 | Malformed XML | old = F-04, cw = CW-01 | stderr starts with `error: old XFDF is not well-formed XML`; no output created; exit 3 | A-16 |
| T-08 | Duplicate old_page in the crosswalk | old = F-01, cw = CW-04 | stderr `error: crosswalk line 3: duplicate old_page 1`; exit 3 | A-04, A-16 |
| T-09 | Bad crosswalk status | old = F-01, cw = CW-05 | stderr `error: crosswalk line 2: status must be SAME, MOVED, CHANGED or REMOVED (got KEEP)`; exit 3 | A-16 |
| T-10 | DOCTYPE rejected | old = F-05, cw = CW-01 | stderr `error: old XFDF contains a DOCTYPE; not allowed`; no output created; exit 3 | A-16 |
| T-11 | Order kept, two runs identical | old = F-09, cw = CW-10, run twice into two empty folders | report rows are `1,c1,VARIABLE,2,2,MIGRATED,AEDECOD` then `2,c2,DOMAIN,1,1,MIGRATED,DM`; new.xfdf and report.csv are byte-identical between the two runs; exit 0 | A-05, C-20 |
| T-12 | BOM and CRLF crosswalk | old = F-01, cw = CW-06 | same stdout and files as T-01; exit 0 | A-02, C-09 |
| T-13 | Kind classification | old = F-06, cw = CW-01 | report rows end `1,d1,DOMAIN,1,1,MIGRATED,LB = Laboratory Test Results`, `2,d2,VARIABLE,1,1,MIGRATED,LBTESTCD = HGB`, `3,d3,CT,1,1,MIGRATED,CT: NY`, `4,d4,OTHER,1,1,MIGRATED,see page 3`, `5,d5,OTHER,1,1,MIGRATED,`; exit 0 | PY-04, C-11 |
| T-14 | Old file missing | `--old missing.xfdf`, cw = CW-01 | stderr starts with `error: cannot read old XFDF missing.xfdf`; exit 2 | A-08 |
| T-15 | Annotation without page | old = F-07, cw = CW-01 | stderr `error: annotation 2: missing page attribute`; no output created; exit 3 | A-16, PY-04 |
| T-16 | Page below the boundary | old = F-08, cw = CW-01 | stderr `error: annotation 1: page must be an integer 0 or more (got -1)`; exit 3 | A-16 |
| T-17 | MOVED row without new_page | old = F-01, cw = CW-08 | stderr `error: crosswalk line 2: MOVED needs a new_page`; exit 3 | A-16 |
| T-18 | SAME row with a different new_page | old = F-01, cw = CW-09 | stderr `error: crosswalk line 2: SAME needs new_page equal to old_page`; exit 3 | A-16 |
| T-19 | CHANGED page | old = F-01, cw = CW-07 | stdout `migrated=0 review=3 removed=0 unmapped=0`; page attributes stay `0`; report status REVIEW with new_page 1; exit 0 | A-13, C-17 |
| T-20 | Report folder missing: nothing written | old = F-01, cw = CW-01, `--out-report nodir/report.csv` | stderr `error: output folder does not exist: nodir`; new.xfdf not created; exit 2 | A-08, A-09 |

## 8. Assumptions and escalations

Step 1 questions, asked in order of damage if guessed wrong. This run was non-interactive, so each default below stands as if the user answered "use defaults".

- [ASSUMED] Q1 Input: the human exports the old aCRF annotations as XFDF from the PDF viewer (default). Wrong if only PDFs are available: a PDF library must be added and pinned (PY-06), and the first non-goal becomes in scope.
- [ASSUMED] Q2 Matching: the human supplies a page-level crosswalk CSV; the tool never guesses a match by comparing text. Wrong if a field-level crosswalk is needed: section 4, section 5 and T-01 to T-04 change.
- [ASSUMED] Q3 Annotations that cannot be moved (page removed, or page missing from the crosswalk) are listed in the report, left out of the new XFDF, and make the exit code 1. They are never dropped silently. Wrong if the user wants exit 0 with a warning: only the exit-code table changes.
- [ASSUMED] Q4 Output: two new files, never overwriting anything, input left untouched.
- [ASSUMED] Q5 Annotation text is copied unchanged, including after a CRF change; the human reviews every REVIEW row. Wrong if text must be rewritten: this becomes a new slice.
- [ASSUMED] Mode is Clinical, not Statistical: the tool produces no derived numbers.
- [ASSUMED] XFDF layout: annotations are children of `annots` with a `page` attribute counted from 0 and a `contents` child holding the text, as in the Adobe XFDF format. Not checked against the XFDF specification text; a real export from the user's viewer must be tried (tier 3). Wrong if the viewer writes the text elsewhere: the `text` column is empty and every kind is OTHER.
- [ASSUMED] Kind patterns (DOMAIN: two characters; VARIABLE: three to eight characters, following the XPT v5 limit of 8 in checklist C-08; CT: prefix `CT:`) are this tool's convention, not a CDISC rule. Wrong patterns only change the report column `kind`.
- [ASSUMED] Page numbers in the crosswalk are the PDF page index plus 1, not the printed page labels.
- [ASSUMED] The exit-code scheme in section 4 is the tool's own (0, 1, 2, 3).
- [ESCALATED] C-17: When a form is used at several visits in the new CRF, should the tool copy its annotations onto every visit page, or only onto the first page that shows the form? The tool currently supports one new page per old page, so the agent must not build any repeat-form handling until this is answered.

## 9. Self-check ledger

| ID | Edge case | Status | Where (section / test) | Patch or reason |
|---|---|---|---|---|
| A-01 | Empty input | Handled | §4, T-05 | |
| A-02 | Encoding and line endings | Patched | §4, T-12 | Added: BOM and CRLF accepted, output UTF-8 without BOM, LF; new test T-12 |
| A-03 | Very large inputs | Handled | §3 | Largest input 20 MB, loaded into memory |
| A-04 | Duplicates and key collisions | Handled | §5, T-08 | Duplicate crosswalk key is exit 3; duplicate annotation names are allowed |
| A-05 | Deterministic output order | Handled | §5, T-11 | Document order, no sort |
| A-06 | Idempotent rerun | Patched | §4, T-06 | Added: exit 2 and a message if an output exists; new test T-06 |
| A-07 | Paths | Handled | §4 | pathlib, spaces allowed, relative to the current folder, file system decides case |
| A-08 | Permissions | Handled | §4, T-14, T-20 | Unreadable input and missing output folder give exit 2 with a message |
| A-09 | Partial failure | Patched | §5, T-20 | Added: check folders first, write temp files, publish both with `os.link`, clean up on failure; new test T-20 |
| A-10 | Destructive actions default to dry run | N/A | §6 | The tool never deletes, moves or overwrites; it refuses instead |
| A-11 | Check-then-act drift | Patched | §5, T-06 | Added: publish with `os.link`, which fails if the target exists at that moment, so no check-then-act gap remains |
| A-12 | Streams | Handled | §4, T-01 | stdout one summary line, stderr for all messages |
| A-13 | Exit codes | Handled | §4, T-03 | Table with 0, 1, 2, 3 |
| A-14 | Dates and time zones | N/A | §6 | The tool reads and writes no timestamps; date attributes of annotations are copied as text |
| A-15 | Secrets | N/A | §6 | No keys, tokens or passwords exist anywhere in the tool |
| A-16 | Input validation at the trust boundary | Handled | §4, T-07 | Every field is checked on read with a one-line error naming the field |
| PY-01 | Python 3.8 syntax only | Handled | §2 | Minimum 3.8 stated, banned syntax listed |
| PY-02 | Explicit encoding | Handled | §4 | Every text read and write names UTF-8; the XML parser reads bytes |
| PY-03 | Float vs Decimal | N/A | §5 | No decimal arithmetic; the only numbers are integer page numbers, and the rectangle is copied as text |
| PY-04 | Missing values | Handled | §5, T-13 | Empty crosswalk new_page, missing contents (empty text) and missing page (error) are separate cases |
| PY-05 | No mutable default arguments | Handled | §3 | Stated as a rule for all modules |
| PY-06 | Dependencies | Handled | §2 | Standard library only; XFDF is XML and ElementTree is enough |
| C-01 | SAS dates | N/A | §6 | No SAS dates are read |
| C-02 | SAS numeric missing | N/A | §6 | No SAS datasets are read |
| C-03 | SAS character missing | N/A | §6 | No SAS datasets are read |
| C-04 | Character comparison | N/A | §5 | The tool never compares character values; text is copied and matched only against fixed patterns |
| C-05 | ISO 8601 --DTC | N/A | §6 | No dates are read or written |
| C-06 | ADaM date imputation | N/A | §6 | No ADaM data |
| C-07 | Study day | N/A | §6 | No dates |
| C-08 | XPT v5 limits | N/A | §6 | No XPT file is read or written; the 8-character limit is only used for the VARIABLE report label |
| C-09 | Encodings | Handled | §4, T-12 | UTF-8 in and out; WLATIN1 and LATIN1 are out of scope because the files are XML and CSV |
| C-10 | Numeric length | N/A | §6 | No SAS numerics |
| C-11 | Controlled terminology | N/A | §5 | CT notes are copied as text and not checked against a codelist; a CT package check is a later slice |
| C-12 | Keys | N/A | §5 | No SDTM datasets; the tool's own key is the document position seq |
| C-13 | ADSL grain | N/A | §6 | No ADSL |
| C-14 | Baseline flag | N/A | §6 | No ADaM data |
| C-15 | define.xml version | N/A | §6 | define.xml is not read or written |
| C-16 | Pinnacle 21 | N/A | §6 | Pinnacle 21 is not used |
| C-17 | aCRF annotations | Escalated | §5, T-02 | Forms used at several visits: when a form appears at several visits in the new CRF, copy the annotations onto every visit page or only the first? Page moves, page changes and removals are handled in section 5 |
| C-18 | TLF counts | N/A | §6 | No TLF output |
| C-19 | QC independence | N/A | §6 | This is a utility, not a production and QC program pair; it shares no study-specific code |
| C-20 | Collation | Handled | §5, T-11 | No text sorting; order is document order |
| C-21 | Subject data | Handled | §6 | Synthetic fixtures only; the counts are of annotations, not of subjects |
| C-22 | SAS formats | N/A | §6 | No SAS datasets are read |

## 10. Hand-off prompt

```text
## Role and goal
You are a coding agent. Build acrf-migrate, a command-line tool for a clinical QC programmer. It copies every annotation from an exported old annotated CRF (XFDF) onto the pages of the new CRF version, using a page crosswalk CSV, and writes a report of what could not be migrated.

## Stack and constraints
- Language and version: Python 3.8 (no X | None syntax, no list[str] generics, no match statements)
- Allowed dependencies: standard library only
- Data rules: synthetic data only. Never read or ask for subject-level data (patient rows, real .sas7bdat or .xpt contents, listings). Use made-up IDs and texts such as the fixtures in the spec.
- Do not change files outside the new folder acrf-migrate/.

## Spec
The file .github/skills/req-to-spec/examples/clinical-acrf-annotation-migration.md is the source of truth. Read it completely before you write code. If this prompt and the spec disagree, stop and ask.

## Steps
1. Scaffold the project as described in spec section 2.
2. Write failing tests first, one per test vector in spec section 7 (T-01 to T-20), using the exact inputs and expected outputs.
3. Run the tests and confirm they fail for the expected reason.
4. Implement until the tests pass. Make the smallest change that works.
5. Run every command listed under "Done when".

## Stop and ask
Do not guess these. Stop and ask the user, quoting the item:
- C-17: When a form is used at several visits in the new CRF, should the tool copy its annotations onto every visit page, or only onto the first page that shows the form? The tool currently supports one new page per old page, so the agent must not build any repeat-form handling until this is answered.

## Done when
All of these exit 0, and you report the command output in your reply:
- python -m unittest discover -s tests -p "test_*.py" (run from the acrf-migrate folder)
- python -m acrf_migrate --old old.xfdf --crosswalk crosswalk.csv --out-xfdf new.xfdf --out-report report.csv (run on synthetic fixtures F-01 and CW-01 from spec section 7, in an empty folder)
```
