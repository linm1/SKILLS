# Edge-case checklist

Every item is a line `- **ID** title: what the spec must state`. The ledger (spec section 9) needs exactly one row per required ID. `scripts/check_spec.py` reads this file to know which IDs are required, so keep the `- **ID**` line format and the `## Part X:` headings exactly.

Rule owner names the place to cite: a reference file in the `qc-clinical-programming` skill (`.github/skills/qc-clinical-programming/references/`, if installed) or a primary source. Never invent a rule; if you cannot cite the owner, mark the point [ASSUMED] in section 8.

## Part A: General (always)

- **A-01** Empty input: say what happens with 0 rows, a 0-byte file and an empty folder (error, empty output or no-op) and the exit code.
- **A-02** Encoding and line endings: name the input encoding (UTF-8, UTF-8 with BOM, cp1252), the output encoding, and whether CRLF and LF are both accepted.
- **A-03** Very large inputs: state the largest expected input (mark it [ASSUMED] if the user gave none) and whether the tool streams or loads it all into memory.
- **A-04** Duplicates and key collisions: name the key, and say what happens when two inputs share it (first wins, last wins, error).
- **A-05** Deterministic output order: name the sort keys and the tie-break so two runs give byte-identical output.
- **A-06** Idempotent rerun: say what happens when the output already exists; never silently overwrite (fail, write `-v2`, or require `--force`).
- **A-07** Paths: Windows vs POSIX separators, spaces in paths, case-insensitive file systems, and how relative paths are resolved.
- **A-08** Permissions: say what happens with an unreadable input or an unwritable output folder, and what message the user sees.
- **A-09** Partial failure: say what is on disk when the run stops halfway (write to a temp name, then rename), and how a rerun recovers.
- **A-10** Destructive actions default to dry run: any delete, move or overwrite needs an explicit flag, and the dry run prints what would change.
- **A-11** Check-then-act drift: re-verify the state right before each delete or overwrite, because it can change after the first check.
- **A-12** Streams: data goes to stdout, diagnostics and progress go to stderr, so piping never mixes them.
- **A-13** Exit codes: give a table (0 success, 1 failed check or bad input data, 2 usage or IO error, or the tool's own scheme).
- **A-14** Dates and time zones: name the time zone and the date format for every timestamp; say when the clock is read and whether tests can fix it.
- **A-15** Secrets: no key, token or password in code, spec, test vectors or the prompt; say where it comes from (environment variable).
- **A-16** Input validation at the trust boundary: every external input is checked on read, with a clear one-line error that names the field and the fix.

## Part PY: Python

- **PY-01** Python 3.8 syntax only: no `list[str]`, no `X | None`, no `match`, no `str.removeprefix`; name the minimum version.
- **PY-02** Explicit encoding: every `open()` and `read_text()` passes `encoding=`; the default is locale-dependent on Windows.
- **PY-03** Float vs Decimal: say which one is used for money, doses and statistics, and build `Decimal` from strings, never from floats.
- **PY-04** Missing values: keep `None`, `NaN` and the empty string distinct, and say how each is read, compared and written.
- **PY-05** No mutable default arguments: use `None` and create the list or dict inside the function.
- **PY-06** Dependencies: standard library first; pin any third-party package to an exact version and say why the stdlib is not enough.

## Part RS: Rust

- **RS-01** Error handling: no `unwrap` or `expect` on runtime paths; use typed errors and map each to an exit code.
- **RS-02** Non-UTF-8 paths: use `PathBuf` and `OsStr` for paths; say what happens when a name is not valid UTF-8.
- **RS-03** Deterministic output: use `BTreeMap` or an explicit sort; `HashMap` iteration order changes between runs.
- **RS-04** Integer math: use checked or saturating arithmetic where overflow is possible; say which casts can truncate.
- **RS-05** Links and loops: say how symlinks, hardlinks and directory loops are handled, including "not detected" for hardlinks where stable Rust has no portable file-identity call (follow, skip or error).
- **RS-06** Rounding: `f64::round` rounds half away from zero and `round_ties_even` does not; name the one used and test a tie.

## Part TS: TypeScript

- **TS-01** Strict mode: `tsconfig` has `"strict": true`; say whether `any` is allowed (default: no).
- **TS-02** Runtime validation: JSON, CLI and file input are validated at runtime, because types vanish after compilation.
- **TS-03** Rounding: `Math.round(-2.5) === -2` (ties go toward +infinity); name the rule needed and test a negative tie.
- **TS-04** Number limits: `Number.MAX_SAFE_INTEGER` (2^53 - 1) and binary floats; say when `BigInt` or a decimal library is needed.
- **TS-05** Empty values: keep `undefined`, `null` and `""` distinct, and say how each is read, compared and written.
- **TS-06** Runtime and modules: Node vs browser APIs (no `fs` in a browser), ESM vs CJS, and the exact Node version.

## Part C: Clinical

- **C-01** SAS dates: a SAS date is days since 1960-01-01 (SAS day to Unix day: subtract 3653); a SAS datetime is seconds since 1960-01-01T00:00:00 (to Unix seconds: subtract 315619200). These subtractions give Unix seconds only if the SAS value is UTC. SAS datetimes carry no time zone: state the source zone and convert local time to UTC first, or the result is off by the UTC offset. Rule owner: SAS documentation on date and datetime values.
- **C-02** SAS numeric missing: `.`, `._` and `.A` to `.Z` are different missing values and must not collapse silently; ascending sort order is `._` < `.` < `.A` < ... < `.Z` < any number. Rule owner: SAS documentation on missing values.
- **C-03** SAS character missing: a blank, the text "NOT DONE" and a null are three different things; say which one each input and output uses. Rule owner: references/sdtm-business-rules.md.
- **C-04** Character comparison: SAS ignores trailing blanks when comparing character values and Python or Rust do not; state which rule applies and test it. Rule owner: SAS documentation on comparison operators; references/sdtm-qc.md.
- **C-05** ISO 8601 --DTC: keep as strings; partial dates are valid, including a hyphen placeholder for a missing middle component (for example `2003---15`); no imputation in SDTM. Rule owner: SDTMIG section 4.4; references/sdtm-business-rules.md.
- **C-06** ADaM date imputation: *DTF is set when a date component was imputed and *TMF when a time component was imputed, each judged on its own part (ADaMIG section 3.1.3) and per the SAP; state the imputation rule or say there is none. Rule owner: ADaMIG; references/adam-business-rules.md.
- **C-07** Study day: there is no day 0; on or after RFSTDTC it is date - reference + 1, before it is date - reference; a partial date gives no study day without imputation. Rule owner: SDTMIG section 4.4; references/sdtm-business-rules.md.
- **C-08** XPT v5 limits, in bytes: variable names at most 8, labels at most 40, character values at most 200; numerics are stored as IBM floating point (precision drift vs IEEE); the FDA requires XPT v5. Rule owner: FDA Study Data Technical Conformance Guide; references/esub-qc.md.
- **C-09** Encodings: WLATIN1 is Windows-1252 and LATIN1 is ISO-8859-1 (byte 0x80 differs); UTF-8 multi-byte characters grow the byte length and can be truncated at a byte limit. Rule owner: SAS documentation on encodings; references/adam-business-rules.md.
- **C-10** Numeric length: a SAS numeric LENGTH below 8 loses precision; say the length and whether round-trip equality is expected. Rule owner: SAS documentation on numeric precision.
- **C-11** Controlled terminology: the CT package version is an explicit input, never a hardcoded list; say what happens with a value not in the codelist. Rule owner: NCI/CDISC controlled terminology; references/sdtm-business-rules.md.
- **C-12** Keys: USUBJID is unique in DM and ADSL; --SEQ is a surrogate key unique within USUBJID per domain (and across all files of a split domain); it is valid as a pointer from SUPP-- and RELREC via IDVAR/IDVARVAL, but never a match key between two independently derived datasets such as production vs QC; state the natural key and the sort order per dataset. Rule owner: SDTMIG; references/sdtm-business-rules.md.
- **C-13** ADSL grain: one row per subject; say what happens when the input has two. Rule owner: ADaMIG; references/adam-business-rules.md.
- **C-14** Baseline flag: ABLFL is set at most once per USUBJID x PARAMCD x BASETYPE; state the baseline rule and the tie-break. Rule owner: ADaMIG; references/adam-business-rules.md.
- **C-15** define.xml version: 2.0 vs 2.1 differ (namespace, Origin Type and Source, Standards, HasNoData); name the version the tool reads or writes. Rule owner: CDISC Define-XML specification; references/esub-qc.md.
- **C-16** Pinnacle 21: pin the engine version and the rule configuration (FDA vs PMDA) so results are repeatable. Rule owner: Pinnacle 21 documentation; references/esub-qc.md.
- **C-17** aCRF annotations: page numbers, form-to-visit matching, forms used at several visits, and drift between annotation text and the CRF version. Rule owner: none in this repo yet (esub-qc.md and sdtm-qc.md only mention the aCRF); mark the rules [ASSUMED] and Escalate the open ones.
- **C-18** TLF counts: zero counts and Big N (the per-arm denominator) follow the display rules in the SAP and shell; state them. Rule owner: references/tlf-business-rules.md.
- **C-19** QC independence: production and QC programs share no study-specific code; say how the tool keeps them separate. Rule owner: references/tlf-qc.md; references/adam-qc.md.
- **C-20** Collation: SAS sort and Python or Rust code-point order differ in case and punctuation; name the order used. Rule owner: SAS documentation on sort order.
- **C-21** Subject data: only synthetic fixtures in tests and examples; summaries suppress small cells (counts 1 to 4 show as `<5`). Rule owner: data boundary in the `spstack` skill (references/data-boundary.md).
- **C-22** SAS formats: no user-defined SAS formats in submission datasets; say how a format is expanded to a value if the tool meets one. Rule owner: FDA Study Data Technical Conformance Guide; references/esub-qc.md.

## Part S: Statistical

- **S-01** Rounding rule: name it exactly. SAS ROUND is half away from zero with a small fuzz near ties; Python and R `round` are half to even; Python `round(2.675, 2)` is 2.67 because of binary floats; `Decimal('2.675')` with ROUND_HALF_UP gives 2.68 but `Decimal(2.675)` does not. SAS-compatible rounding needs test vectors checked against SAS output.
- **S-02** Comparison tolerance: name METHOD and CRITERION. PROC COMPARE uses EXACT when both are omitted, RELATIVE when only CRITERION is given, and CRITERION defaults to 0.00001. Use exact comparison for IDs, flags, counts and text.
- **S-03** Denominators: state the denominator for each cell and the result when it is zero (blank, 0 or "NE").
- **S-04** Missing values: say whether each statistic excludes them or propagates them, and which count is reported.
- **S-05** Small n: define the result for n = 0, for n = 1 (sample SD with divisor n-1, SAS VARDEF=DF, is undefined; population SD with divisor n, VARDEF=N, is 0; name the divisor) and for a constant group.
- **S-06** Percentile definition: pin it (SAS PCTLDEF, R `type`, NumPy `method`); the default differs between tools.
- **S-07** Random numbers: name the generator and the seed, and say whether the output must match across languages (usually it cannot).
- **S-08** P-value display: give the lower display bound (for example `<0.001`) and the number of decimals.
- **S-09** Precision display: state significant figures vs decimal places, and when rounding is applied (only at display, not before further math).
- **S-10** Windows and cutoffs: say whether each window and cutoff boundary is inclusive or exclusive, and test a value exactly on the edge.
- **S-11** Units and factors: state unit conversions and the days-per-month and days-per-year factors used.
