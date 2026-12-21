---
name: sas-schema
description: 'Portable bundled SAS schema workflow. Use when you need to analyze or list SAS7BDAT files without a preinstalled sas-schema command, run the bundled Python entrypoint, or adjust the vendored analyze/list behavior inside this skill.'
argument-hint: 'What SAS file, folder, or portable sas-schema task do you need help with?'
---

# SAS Schema

This skill is self-contained. Do not assume a global `sas-schema` command or a checked-out repository. Use the bundled resources in this skill folder.

## Data boundary

On real study data, only `--schema-only` output may reach an AI model. Never run `analyze` without `--schema-only` on a real study folder, and never paste its output to a model: normal output includes raw values and counts. Agents must not run `analyze` on real data themselves; the human runs it.

## Portability

The bundle targets **Python 3.8+ on Linux, macOS, or Windows**. The source uses only `typing`-based annotations and stdlib that exists on 3.8, so the floor is the dependency set, not the code. `requirements.txt` pins `pandas` and `numpy` with environment markers so a single `pip install -r ./scripts/requirements.txt` resolves to 3.8-compatible versions on Python 3.8 and to current versions on 3.9+. If you change dependencies, keep that floor intact — `pandas>=2.1` and `numpy>=1.25` dropped Python 3.8 and will break the promise.

## Bundled Resources

- Entry point: [run_sas_schema.py](./scripts/run_sas_schema.py)
- Dependency list: [requirements.txt](./scripts/requirements.txt)
- CLI implementation: [cli.py](./scripts/portable_sas_schema/cli.py)
- Core analysis logic: [schema_analyzer.py](./scripts/portable_sas_schema/core/schema_analyzer.py)
- Date and type helpers: [date_analyzer.py](./scripts/portable_sas_schema/core/date_analyzer.py), [type_analyzer.py](./scripts/portable_sas_schema/core/type_analyzer.py)

## When to Use

- Run or explain schema extraction without relying on a preinstalled `sas-schema` command
- Choose between discovery, single-file analysis, and batch analysis
- Hand off a portable analyze/list workflow to another user
- Tune `--threshold`, `--recursive`, `--max-files`, `--indent`, `--output`, `--schema-only`, `--out-dir`, or `--debug`
- Modify the bundled Python implementation instead of a separate source repository

## Procedure

1. Start from this skill folder, not from an external repository.
2. Verify Python and install the bundled dependencies if needed.
   - Check Python: `python --version`
   - Install requirements: `python -m pip install -r ./scripts/requirements.txt`
   - On the team Linux server use `/bin/python3.8`, or the repo's `.venv` created by `setup.sh` at repo root (`./.venv/bin/python`).
3. Smoke test the bundled CLI.
   - Run: `python ./scripts/run_sas_schema.py --help`
4. Identify the requested outcome.
   - Find candidate `.sas7bdat` files: `python ./scripts/run_sas_schema.py list <dir> [--recursive]`
   - Analyze one file: `python ./scripts/run_sas_schema.py analyze <file> [--threshold F] [--output FILE] [--debug]`
   - Analyze a folder: `python ./scripts/run_sas_schema.py analyze <dir> [--recursive] [--max-files N] [--threshold F] [--out-dir DIR] [--schema-only] [--debug]`
   - Change behavior: edit [cli.py](./scripts/portable_sas_schema/cli.py) or the relevant file under `./scripts/portable_sas_schema/core/`
5. For `analyze`, branch by path type.
   - File path: expect schema JSON on stdout unless `--output` is set; exit code is non-zero when the JSON result reports `"success": false`
   - Directory path or `--batch`: expect one `.json` file per analyzed `.sas7bdat` under `--out-dir` (default `./sas-schema-out` in the current folder), mirroring relative paths (`--recursive` keeps `a/dm.json` and `b/dm.json` apart); it refuses (exit 2) an output dir that is the data folder or inside it, so nothing is written into the data folder. Also a JSON summary on stdout and a human-readable completion line on stderr; exit code is non-zero when any file failed (`failed_analyses > 0`) or a write was refused because it would land inside the data folder (`refused_writes > 0`)
   - The out dir is not cleaned first: existing `.json` files are overwritten, and files from an earlier run stay. Use a fresh `--out-dir` per study so schemas from two studies never mix.
   - stdout carries only JSON; the human-readable line goes to stderr. To consume the JSON, capture stdout alone — `... > out.json 2>/dev/null`, or `subprocess.run(..., stdout=PIPE, stderr=DEVNULL)`. Merging the two streams (e.g. PowerShell `$(...)`, `subprocess.check_output` without redirecting stderr) prepends the stderr line and makes the result unparseable.
6. Validate the narrowest slice after each change.
   - Parser and help changes: `python ./scripts/run_sas_schema.py --help`
   - CLI behavior changes: run one focused `list` or `analyze` command against a small test file or folder
   - Output contract changes: confirm the JSON parses and batch mode still writes `.json` files under `--out-dir`, none in the data folder

## Code lists

A code list is the set of unique terms of a categorical column (`--TESTCD`, `--CAT`, severity, outcome, units, `VISIT`, `VISITNUM`, `EPOCH`, `ARM`, `SEX`, `RACE`, raw names such as `VISIT_NAME` or `TREATMENT_ARM`, ...). Selection is automatic and deterministic ([codelist_rules.py](./scripts/portable_sas_schema/core/codelist_rules.py)). A column is first checked against exclusion rules, then against the threshold.

| `code_list_excluded` | Meaning |
|---|---|
| `identifier` | Subject, site, investigator, study, sequence or link name (`USUBJID`, `SITEID`, `INVNAM`, `PATNO`, `--SEQ`, `--SPID`, names starting `ID` or ending `ID`/`NO`/`NUM`/`NUMBER`, such as `ID_SUBJ`, `SCREENNUM`), or a label naming a subject/patient/site/center/investigator/sponsor/study/protocol id, number, code or name. Raw names such as `VISIT_*`, `*_ARM`, `*FL` and `*UNIT` are checked part by part, so `VISIT_ID`, `SITE_ARM`, `VISIT_NOTE` or `VISIT_READING` are excluded |
| `id_like_values` | Character values shaped like codes (a run of 2+ digits with no spaces: `S01`, `1001`, `001-002`, `ABC-01-0003`; this also drops dose-like terms such as `10MG` under non-CDISC names) or about one distinct value per row |
| `quasi_identifier_country` | `COUNTRY` unless the file has a site column and every country has 2 or more distinct non-blank sites (`SITEID`/`SITE`/`CENTRE` or `SITE*`/`CENTRE*` names ending in ID/NO/NUM/CODE/NAME; `SITE_STATUS` and investigators do not count as sites) (a single-site country identifies the center) |
| `date_time` | Date/time names (`--DTC`, `--DY`, `--DUR`, ...), SAS date/time formats, date/time values, or date/clock-shaped text in any layout such as `2024-01-15`, `01/16/2024`, `08:30`; one date-shaped term is enough (checked for every name, including `VISIT`) |
| `result` | `--ORRES`, `--STRESC`, `--STRESN`, `AVAL`, `BASE`, `CHG`, `*RESULT`, `*VALUE`, `*READING`, `*MEASURE`, `*FINDING`, or mostly decimal numbers, with or without a unit, such as `36.5` or `36.5 C` (units such as `--ORRESU` are allowed) |
| `free_text` | `--TERM`, `--MODIFY`, `--COVAL`, comments/notes/remarks, "specify/other" fields, long text (median over 40 characters or mostly 8+ words) |
| `numeric_measurement` | Numeric columns other than coded ones (`VISITNUM`, `--TPTNUM`, `*N` twins of a code-list name such as `AVISITN`, columns with SAS value labels) |
| `all_missing` | No non-missing values |
| `above_threshold` | Too many distinct terms (below) |

Threshold: with n non-missing values and u distinct non-missing values, a column qualifies when `u <= max(F * n, 10)`, where F is `--threshold` (default 0.05, 0.0-1.0). Missing values (NaN or blank) are not terms and not part of n or u. The floor of 10 keeps `SEX` and `RACE` on small files.

Per column the output has either `code_list` (`{term: count}`) with `code_list_coverage_pct` (share of rows holding one of the terms, 1 decimal) and `missing_count`, or `code_list_excluded` (reason only, never values).

`--schema-only` emits `has_code_list: true`, `code_list_terms` (sorted terms, no counts) and `code_list_coverage_pct` for qualifying columns, and `code_list_excluded` otherwise. It re-checks the name and label rules, the date evidence and the date, id-like and decimal value shapes on the terms before emitting them, so identifiers, results and dates never appear. Terms carry no counts, but a rare term (for example an uncommon `RACE`) still appears once it qualifies.

## Decision Points

- If `sas-schema` already exists on `PATH`, ignore it unless the user explicitly asks for the installed command. Prefer the bundled runner so the skill stays portable.
- If dependencies are missing, install from [requirements.txt](./scripts/requirements.txt) instead of pointing to another repository or shell wrapper.
- Prefer `list` before `analyze` when the user does not yet know which SAS files exist.
- Prefer single-file `analyze` with `--output` when the user wants one stable JSON artifact.
- Prefer batch `analyze` only for directories, and cap scope with `--max-files` when the directory contents are uncertain.
- A column qualifies for a code list when unique/non-missing is at or below `--threshold` (default 0.05, with a floor of 10 terms). Raise `--threshold` when a categorical column reports `above_threshold`; lower it for fewer lists. Raising it never admits identifiers, results or dates: those are excluded by name and value shape first.
- Use `--schema-only` whenever the JSON will be sent to an AI model: it drops `row_count`, `unique_count`, code list counts and `missing_count`, and date `match_*`/`partial_date_analysis` statistics. It keeps the categorical terms (see Code lists). It keeps column labels, the file label and the file name verbatim: a human must read those before the output goes to a model, because a label or file name can itself carry a subject or site code.
- Use `--debug` only when diagnosing parser or metadata issues. Normal JSON consumers should ignore stderr.
- If the user asks for MCP server features or SDTM Excel parsing, treat that as a separate expansion unless they explicitly want those modules bundled into this skill too.

## Quality Checks

- The skill does not depend on private paths, a checked-out repo, or a preinstalled `sas-schema` command.
- The bundled runner works via `python ./scripts/run_sas_schema.py --help`.
- The command matches the actual path type and requested outcome.
- JSON from `--output`, or from stdout **with stderr separated**, parses cleanly and includes `"success"`. (In batch mode stderr carries a completion line; do not capture it into the JSON — see step 5.)
- Batch runs create the expected `.json` files under the out dir (mirrored paths) and none in the data folder; the summary reports `out_dir` (left out, with `folder_path`, under `--schema-only`). An existing output file with more than one hard link is refused, not overwritten.
- `file_path` / `folder_path` values in the JSON use OS-native separators (backslashes on Windows, forward slashes on Linux). Consumers should not assume a fixed separator.

## Notes

- The bundled entrypoint exposes the same `analyze` and `list` CLI surface as `sas-schema`.
- The portable bundle intentionally includes the analyze/list CLI only. It does not bundle the FastMCP server or the SDTM Excel tooling.
- The implementation supports `--batch`, `--recursive`, `--max-files`, `--threshold`, `--output`, `--schema-only`, `--out-dir`, `--debug`, and `--indent`.
- Keep future edits inside `./scripts/` so the skill stays self-contained.