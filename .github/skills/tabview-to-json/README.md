# tabview-to-json

`tabview-to-json` is a Windows-friendly extraction skill and script bundle for turning tabular files into JSON without writing custom parsers.

The intended agent path is headless:

- `scripts/extract.py` is the primary entrypoint for CSV, `.xlsx`, and `.xlsm` extraction.
- `python -m scripts view ...` is manual viewer infrastructure, not the default automation path.
- Unknown-structure `.xlsm` work follows a fixed discovery chain: `--sheet _dummy_` -> `--raw-top` -> `--header-row`.

## What This Project Contains

Core extraction surface:

- `scripts/extract.py` - headless extractor used by agents
- `scripts/csvseljson.py` - local viewer and `/data` backend used by `extract.py`
- `scripts/__main__.py` - module dispatch so `python -m scripts ...` works
- `SKILL.md` - skill instructions
- `agent.md` - agent-facing operating manual
- `reference/` - filter syntax, API contract, and troubleshooting docs

## Environment

This repo is designed around the Windows setup used in this workspace.

- Use `python` directly on Windows.
- `.xlsm` parsed directly as zip/XML — no Excel or PowerShell required.
- The extraction scripts target Python 3.8+.

There is no project-local dependency bootstrap script. In this workspace, the scripts run with the existing Python installation.

## Supported Inputs

- `.csv`
- `.xlsx`
- `.xlsm` (macros ignored; no Excel required)

Not supported:

- `.xls` directly; save it as `.xlsx` first

## Quick Start

Run from the tabview-to-json skill folder.

### Headless extraction

```powershell
python scripts\extract.py data.csv --out result.json

python scripts\extract.py study.xlsx --sheet ADSL --where "int(AGE or 0) > 50 and SEX == 'F'" --cols USUBJID AGE SEX ARM --out adsl_filtered.json

python -m scripts data.xlsm --sheet Status --header-row 6 --where "'Jordan Lee' in str(row.get('QC Programmer(s)', ''))" --cols 1 2 --out result.json
```

### Manual viewer

Only use the viewer when a human explicitly wants to inspect the table visually.

```powershell
python -m scripts view result.json
python scripts\extract.py data.xlsx --out result.json --view
```

## Unknown-Structure `.xlsm` Workflow

For ambiguous `.xlsm` work, the project deliberately uses a strict discovery sequence.

1. Discover sheets with a guaranteed-miss sheet name.
2. Probe raw rows on the chosen sheet.
3. Extract with the discovered header row.

Example:

```powershell
python -m scripts data.xlsm --sheet _dummy_
python -m scripts data.xlsm --sheet Status --raw-top 5
python -m scripts data.xlsm --sheet Status --header-row 6 --where "'Jordan Lee' in str(row.get('QC Programmer(s)', ''))" --cols 1 2 --out result.json
```

Rules that matter:

- Do not invent flags like `--probe` or `--sheet-info`.
- Do not combine `--raw-top` and `--header-row` in the same command.
- Do not switch to pandas, openpyxl, xlrd, or custom CSV/XLSX parsing.
- If the user asked for only `Output Identifier` and `Title`, keep the result to `--cols 1 2`.
