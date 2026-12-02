---
name: code-mode
description: >-
  Batch multi-step reads, searches, shell probes, web fetches, and PDF/XLSX/JSON
  slicing into one bounded Python call to keep raw payloads out of context. Use
  when inspecting >2 files, running parallel git/rg/test probes, fetching web
  docs or paginated APIs, or slicing large files (PDF, Excel, logs, JSONL).
---

# Code Mode (`scripts/cm.py`)

Collapse multi-turn exploration and raw payload dumps into **one script execution** that filters, joins, and slices locally, printing only the compact answer. Works with **Python 3.8+ stdlib only** (no Node, no admin rights required; optional `pymupdf`/`openpyxl`/`bs4` auto-detected when present).

Script path: `<skill-dir>/scripts/cm.py` (resolve `<skill-dir>` from this skill's folder, typically `~/.agents/skills/code-mode`).

## Procedure

1. **Batch in one call.** When a question needs multiple reads, searches, git checks, or URL fetches, run a single `cm.py exec` (or CLI subcommand) instead of sequential file/shell/fetch calls.
2. **Outline before slicing.** Inspect structure first (`outline`, `pdf_toc`, `xlsx_overview`), then pull only the target symbol lines, page numbers, or cell range (`read_slice`, `pdf_slice`, `xlsx_slice`).
3. **Park raw data off-context.** Save large intermediate responses with `store("key", data)` and print only counts, matching fields, or top-N rows via `emit(...)`. Pull slices later with `load("key")`.
4. **Stay inside the output budget.** `cm.py exec` enforces a `--budget` stdout cap (default `6000` chars) and auto-spills overflows into `store()`.

## Quick Invocations

Use `python3` on Linux/macOS or `python` on Windows (`$CM` = `<skill-dir>/scripts/cm.py`):

```bash
# Linux / macOS / Git Bash — inline Code Mode script (all helpers pre-injected)
python3 "$CM" exec <<'PY'
res = batch(["git status --short", "git diff --stat", "rg -n 'TODO' src"])
o = outline(["src/app.py", "src/api.py"])
emit({"git": [r["out"] for r in res], "outline": o})
PY
```

```powershell
# Windows PowerShell — inline Code Mode script
@'
res = batch(["git status --short", "git diff --stat"])
emit({"git": [r["out"] for r in res], "outline": outline("src/app.py")})
'@ | python "$CM" exec
```

```bash
# Cross-platform CLI shortcuts (zero Python boilerplate)
python3 "$CM" doctor                                            # check Python & optional backends
python3 "$CM" batch "git status -s" "git diff --stat"
python3 "$CM" outline src/app.py docs/spec.md
python3 "$CM" slice src/app.py --pattern "def handle_" --context 4
python3 "$CM" fetch https://example.com/docs -q "authentication rate limit"
python3 "$CM" pdf report.pdf                                    # TOC + previews
python3 "$CM" pdf report.pdf --pages 12 --render-dir ./tmp      # PNG render requires pymupdf
python3 "$CM" xlsx data.xlsx                                    # sheets + headers (stdlib fallback)
python3 "$CM" xlsx data.xlsx --sheet Q4 --range A1:F20
```

## Pre-Injected Helpers in `cm.py exec`

| Helper | Purpose |
| --- | --- |
| `batch(cmds, cwd=None, timeout=30, max_chars=1200)` | Run shell commands concurrently; overflows spill to `store()`. |
| `rg(pattern, path=".", glob=None, max_matches=60)` | Ripgrep (with Python fallback) returning compact `file:line: text`. |
| `outline(paths)` | AST symbols (`.py`), regex symbols (`.ts`/`.js`/`.ps1`/`.go`/`.rs`), headings (`.md`), JSON shapes, PDF TOC, or XLSX sheets. |
| `read_slice(path, start=1, end=None, pattern=None, context=3, before=None, after=None, max_lines=120)` | Exact line range or regex-matched hunks with line numbers (asymmetric `before`/`after` supported). |
| `fetch(urls, query=None, max_chars=2500)` | Parallel HTTP fetch; strips HTML boilerplate (`bs4` or stdlib fallback); extracts query-matched sections; saves full clean text to `store()`. |
| `pdf_toc(path)` / `pdf_slice(path, pages, render_dir=None)` | Inspect TOC first, then extract text (PyMuPDF → `pypdf` → `pdftotext`) or render exact chart pages to PNG (PyMuPDF). |
| `xlsx_overview(path)` / `xlsx_slice(path, sheet, cell_range=None)` | Inspect sheet names/headers first, then read target range (`openpyxl` or pure-stdlib `zipfile`+XML fallback). |
| `store(key, val)` / `load(key)` / `list_store()` | Persistent temp-dir scratchpad across turns (scope via `--session` or `$CM_SESSION`). |
| `emit(data, max_chars=4000, store_key=None)` | Print bounded output; auto-spills full payload to `store()` on overflow. |

## When to Skip

Use native `read_file` directly for a single small file (<150 lines) you are about to edit, and `edit_file` / `write_file` for file edits.
