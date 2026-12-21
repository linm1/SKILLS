# Duplicate file finder (dupfind)

- **Title:** A single-binary command-line tool that finds files with identical content in one folder, reports the groups and the space they waste, and deletes the extra copies only with --apply.
- **Mode:** General
- **Target language:** Rust
- **Runtime & dependencies:** Rust 1.87.0 stable, edition 2021, to build; the built binary needs no runtime. Targets: Windows x86_64 (MSVC, static CRT) and Linux x86_64 (musl, static). Standard library only, no crates.
- **Data boundary:** The tool reads file contents under the folder the user names and writes nothing except deletions made by --apply. The coding agent uses requirement text and synthetic fixtures it creates in temporary folders. It never runs the tool on the user's real folders.

## 1. Problem and scope

The user has folders that hold many copies of the same file. They want to see which files are identical by content, how much disk space the extra copies waste, and then remove the extra copies in a second, deliberate step. They need one executable they can copy onto a Windows or Linux machine that has no Python or other runtime installed. Speed matters because folders can hold hundreds of thousands of files.

In scope:

- One folder argument, scanned recursively.
- Files are identical when their bytes are identical. Names, dates and permissions are ignored.
- A text report on stdout: each group of identical files and the bytes wasted.
- With --apply, delete every copy except one kept copy per group.
- Windows x86_64 and Linux x86_64 binaries.

Non-goals (not in this slice):

- A GUI, JSON or CSV output, a progress bar.
- More than one folder, include or exclude patterns, a minimum-size flag.
- Keep rules other than "first path in byte order".
- Recycle Bin or Trash. Deletion is permanent.
- Near-duplicate or similar-content detection.
- Replacing duplicates with hard links or symlinks.
- Removing folders that become empty.
- macOS, ARM and 32-bit builds (not tested).

## 2. Language, runtime and packaging

Rust is chosen because the user needs one binary with no runtime and the work is heavy file hashing. Runner-up: Python 3.8, which loses because it needs an installed interpreter.

- Crate name: `dupfind`. Library crate `dupfind` plus binary `dupfind`. Folder: `dupfind/` (new, created by the agent).
- Setup: `rustup toolchain install 1.87.0`
- Build: `cargo build --release`
- Static Windows build: add `dupfind/.cargo/config.toml` with `[target.x86_64-pc-windows-msvc]` and `rustflags = ["-C", "target-feature=+crt-static"]`, then run `cargo build --release --target x86_64-pc-windows-msvc`.
- Static Linux build: `rustup target add x86_64-unknown-linux-musl`, then `cargo build --release --target x86_64-unknown-linux-musl`.
- Test: `cargo test`
- Run: `dupfind FOLDER` (report only) or `dupfind --apply FOLDER` (report, then delete).

## 3. Architecture and interface

Files:

| File | Owns |
|---|---|
| `src/main.rs` | Argument parsing, wiring, mapping errors and counts to exit codes. |
| `src/lib.rs` | Re-exports the modules below so tests can call them. |
| `src/error.rs` | Enum `DupError` (usage, folder unreadable, not a folder, report write failed). |
| `src/scan.rs` | Folder walk. Returns the list of regular files and a count of read errors. |
| `src/group.rs` | Grouping by size, hash, then byte comparison. Returns duplicate groups. |
| `src/report.rs` | Report text and `human_size`. |
| `src/apply.rs` | Re-verify and delete the extra copies. |
| `tests/cli.rs` | Runs the built binary against fixtures. |

Data flow:

1. Parse arguments.
2. Walk the folder, collect regular files with their sizes.
3. Group by size, hash same-size files, confirm by byte comparison.
4. Sort, print the report.
5. With --apply, delete the extra copies one by one and print the result.

Public interface (signatures only):

- `pub fn scan(root: &Path, warn: &mut dyn Write) -> Result<Scan, DupError>`
- `pub fn find_groups(files: Vec<FileEntry>, warn: &mut dyn Write) -> GroupResult`
- `pub fn render_report(scanned: usize, read_errors: usize, groups: &[Group], apply: bool) -> String`
- `pub fn human_size(bytes: u128) -> String`
- `pub fn wasted_bytes(copies: usize, size: u64) -> u128`
- `pub fn delete_extras(groups: &[Group], out: &mut dyn Write, warn: &mut dyn Write) -> ApplyResult`
- `FileEntry { rel: PathBuf, abs: PathBuf, size: u64 }`. `Group { size: u64, members: Vec<FileEntry> }`; `members[0]` is the kept copy.

Code rules:

- No `unwrap`, `expect` or `panic!` on any runtime path. Tests may use them.
- Every function that can fail returns `Result`. `main` maps `DupError` to exit 2. Read errors and failed deletions are counted, and `main` maps a non-zero count to exit 1.
- Report text is built with `writeln!` to a locked stdout. Never use `println!`, which panics on a closed pipe.
- Sizes are `u64`. Every total, product and `human_size` input is `u128`. Widen with `u128::from`; never narrow with `as`.

## 4. Inputs, outputs and errors

Command line: `dupfind [--apply] FOLDER`

| Name | Type | Default | Meaning |
|---|---|---|---|
| FOLDER | path, required, exactly one | none | Folder to scan. May be relative or absolute. A name that starts with `-` must be written as `./-name`. |
| --apply | flag | off | Delete the extra copies after the report. May appear before or after FOLDER. |
| -h, --help | flag | off | Print the usage text to stdout and exit 0. |

Usage text (three lines, exact):

```text
usage: dupfind [--apply] FOLDER
Find files with identical content under FOLDER and report the space they waste.
Without --apply nothing is deleted. With --apply, extra copies are deleted.
```

Stdout (report). Lines in this order; every line ends with LF; text is UTF-8:

```text
files scanned: N
read errors: K
duplicate groups: G
extra copies: E
wasted space: B bytes (H)
```

- Then a blank line.
- If G is 0: the line `no duplicates found`.
- If G is above 0: for each group `group I: C copies, S bytes each (HS), W bytes wasted (HW)`, followed by one line `  keep   REL` and then one line `  extra  REL` per extra copy. Two spaces, the word, then spaces so REL starts in column 10.
- If G is above 0 and no --apply: a blank line, then `dry run: nothing deleted. Rerun with --apply to delete E extra copies.`
- If G is above 0 and --apply: a blank line, then one line `deleted REL` for each deleted file as it happens, then `deleted: D, failed: F, freed: X bytes (HX)`.

Terms: N is the number of regular files found. K is the number of read errors (warnings). G, E, B as defined in section 5. H, HS, HW, HX are `human_size` text. REL is the path relative to FOLDER with `/` as separator on every OS. No plural handling: the words `copies` and `bytes` are fixed.

Stderr: one line per problem, no progress output.

- `warning: skipped REL: REASON` for an entry that could not be read.
- `warning: not deleted REL: REASON` for an extra copy that was not deleted.
- `error: MESSAGE` for a fatal error, followed by the usage text when the cause is a usage error.
- If stdout cannot be written or flushed: `error: cannot write report: OS_ERROR`, exit 2. The report is flushed before the first deletion. If that flush fails, nothing is deleted.

Exit codes:

| Code | Meaning | Message to stderr |
|---|---|---|
| 0 | Run finished with no read errors and (with --apply) no failed deletions. Finding duplicates is not a failure. | none |
| 1 | Run finished but at least one read error or failed deletion happened. | one warning line per problem |
| 2 | Usage error, FOLDER missing, unreadable or not a folder, or stdout cannot be written. | `error: missing FOLDER`, `error: unknown option NAME`, `error: unexpected argument NAME`, `error: cannot read folder FOLDER: OS_ERROR`, `error: not a folder: FOLDER`, `error: cannot write report: OS_ERROR` |

## 5. Core logic and domain rules

Scale: the tool must handle 1,000,000 files and 10 TiB in one folder. Memory grows with the number of files (one path and one size each), never with file size. File content is read in 1 MiB chunks and never loaded whole.

Steps, in order:

1. Parse arguments. Any argument starting with `--` or `-` other than the two flags is `unknown option`. A second positional argument is `unexpected argument`.
2. Check FOLDER with `fs::metadata` (follows a symlink given as FOLDER). Missing or unreadable: exit 2. Not a directory: exit 2. A relative FOLDER is resolved against the current directory with `std::path::absolute`. Sorting is case-sensitive on every OS.
3. Walk the tree with an explicit stack (no recursion). For each entry call `symlink_metadata`.
   - Symlink: ignore it. Do not follow, do not count, no message.
   - Regular file: record `FileEntry`.
   - Directory: push it.
   - Anything else (device, socket, pipe): ignore.
   - All file system calls use `PathBuf` and `OsString`. A name is converted with `to_string_lossy` only to print it or to sort it.
   - A directory at depth 65 or deeper is not entered (FOLDER is depth 0, its subfolders depth 1). Print `warning: skipped REL: too deep (limit 64)`, add 1 to K. This stops loops made by junctions.
   - Hard links are not detected. Two paths to the same data count as two copies.
   - Any read error on a directory or entry: print `warning: skipped REL: OS_ERROR`, add 1 to K, continue.
4. Group files by size in a `BTreeMap`. Drop files of size 0 (they waste nothing) and sizes that occur once.
5. Hash each remaining file with `std::collections::hash_map::DefaultHasher::new()`, feeding it the content in 1 MiB chunks. Use `std::thread::scope` with min(available parallelism, 8) workers. The hash only narrows candidates; it never decides equality. A file that cannot be read: warning `skipped`, K plus 1, drop it.
6. Bucket by (size, hash) in a `BTreeMap`. Worker results are put back in input order, so thread timing never changes the output. Drop buckets of one file.
7. Inside a bucket, sort the files by REL (step 8 key). Walk them in order. Compare each file byte by byte, in 1 MiB chunks, with the first member of each existing class. Join the first class that is equal; otherwise start a new class. Drop classes of one file.
8. Sort key for REL: the bytes of the display string (UTF-8, invalid parts as U+FFFD), then the OS string as tie-break. Inside a group the first member is the kept copy. Groups sort by wasted bytes, largest first; ties by the REL of the kept copy.
9. Wasted bytes of a group is `wasted_bytes(copies, size)`, which is (copies - 1) times size computed in `u128`. B is the sum over groups. E is the sum of (copies - 1). X is the sum of deleted sizes, also `u128`.
10. Print the report and flush stdout. With --apply, run `delete_extras`.

`human_size(bytes)`:

| Condition | Output |
|---|---|
| bytes below 1024 | `N B` |
| bytes from 1024^k up to below 1024^(k+1), k = 1, 2, 3 | tenths = (bytes * 10 + 1024^k / 2) divided by 1024^k, integer division; print `T.t UNIT` where T is tenths divided by 10 and t is the remainder. UNIT is KiB, MiB, GiB for k = 1, 2, 3. |
| bytes from 1024^4 up | same with k = 4 and UNIT `TiB`; no larger unit. |

Rounding is half up, in integers. No floating point.

`delete_extras`, for each extra copy of each group in report order:

| Order | Check | On failure: reason |
|---|---|---|
| 1 | `symlink_metadata` of the extra | NotFound: `file is gone`; other error: the OS error text |
| 2 | The extra is a regular file | `not a regular file` |
| 3 | The extra's length equals the group size | `size changed` |
| 4 | The kept copy exists and is a regular file | `keeper missing` |
| 5 | Byte-compare the extra with the kept copy | differ: `content changed`; read error: the OS error text |
| 6 | `remove_file` on the extra | the OS error text |

If all six pass: print `deleted REL`, add 1 to D, add the size to X. On any failure: print `warning: not deleted REL: REASON` to stderr and add 1 to F. The kept copy is never deleted. A read-only file on Windows fails at step 6; it is not forced.

## 6. Data boundary and safety

- The tool reads the content of regular files under FOLDER. It writes nothing; its only side effect is `remove_file` under --apply.
- The tool opens no network connection and reads no environment variable.
- Tests and examples use synthetic files created in a temporary folder under `std::env::temp_dir()` with a name that contains the process id. The test removes it at the end. Fixtures hold made-up text such as `hello`.
- Destructive action: delete extra copies. It runs only with --apply. The dry run prints the same `extra` lines.
- There is a short gap between the byte comparison and `remove_file`. A file changed inside that gap is still deleted. This is a known limit.
- No secrets exist in code, spec or prompt.
- Partial failure: each deletion is one `remove_file` call and is independent of the others. The tool writes no temporary files. If a deletion fails or the process is killed, the files already deleted stay deleted and the rest stay on disk. A rerun scans again and finishes the work.
- Hard links: deleting one path of a hard-linked pair frees no disk space. `wasted space` and `freed` in the report are the summed sizes of the extra or deleted paths, not measured disk space, so with hard links they overstate it (T-26 shows this). No data is lost, because the kept path still holds the content.

## 7. Verification plan and test vectors

Tiers (spstack `verification-tiers.md`; the schema tier does not apply): tier 2, synthetic data, for every test below; the agent runs them alone with `cargo test`. Tier 3 is a human dry run on a real folder with no --apply; the agent cannot do it.

Fixtures (file name, then content; paths relative to the fixture folder):

- F1: `a.txt` = `hello`; `my docs/b.txt` = `hello`; `my docs/c.txt` = `hello`; `d.txt` = `world`; `e.txt` = `x`.
- F2: empty folder.
- F3: `a` = empty file; `b` = empty file.
- F4: `x1.bin` = `a`; `x2.bin` = `a`; `big1.bin` = 2048 bytes of `A`; `big2.bin` = 2048 bytes of `A`.
- F5: `p.txt` = `aa`; `q.txt` = `aa`; `r.txt` = `bb`; `s.txt` = `bb`.
- F6: `a.txt` = bytes 61 0D 0A; `b.txt` = bytes 61 0A 0A.
- F7: `big1.bin` = 5242880 bytes of `A`; `big2.bin` = 5242880 bytes of `A`; `big3.bin` = 5242879 bytes of `A` then one byte `B`.
- F8 (Linux): `a.txt` = `hello`; a file named with bytes `zz`, FF, `.txt` = `hello`.
- F9 (Linux, not root): `a.txt`, `b.txt`, `locked.txt` each = `hello`; `locked.txt` has mode 000.
- F10: `a.txt` = `hello`; a chain of 65 folders each named `d` (`d/d/.../d`, 65 segments) with `f.txt` = `hello` in the deepest.
- F11 (Linux): `a.txt` = `hello`; `h.txt` = a hard link to `a.txt`.

| Test ID | Scenario | Exact input | Expected output / exit code | Checklist IDs |
|---|---|---|---|---|
| T-01 | Normal case, dry run, folder with a space in its name | `dupfind F1` | stdout equals block T-01; stderr empty; exit 0; all 5 files still exist | A-04, A-07, A-10 |
| T-02 | Apply deletes the extra copies | `dupfind --apply F1` | stdout equals block T-02; exit 0; `a.txt`, `d.txt`, `e.txt` exist; `my docs/b.txt` and `my docs/c.txt` are gone | A-10, A-09 |
| T-03 | Empty folder | `dupfind F2` | stdout equals block T-03; exit 0 | A-01 |
| T-04 | Zero-byte files are ignored | `dupfind F3` | stdout equals block T-04; exit 0 | A-01 |
| T-05 | Groups sorted by wasted bytes, largest first | `dupfind F4` | stdout equals block T-05; exit 0 | A-05 |
| T-06 | Equal wasted bytes: sort by kept path | `dupfind F5` | stdout equals block T-06; exit 0 | A-05 |
| T-07 | `human_size` boundaries | 0; 1023; 1024; 1280; 1048575; 1048576; 1099511627776; 18446744073709551615 | `0 B`; `1023 B`; `1.0 KiB`; `1.3 KiB`; `1024.0 KiB`; `1.0 MiB`; `1.0 TiB`; `16777216.0 TiB` | RS-06 |
| T-08 | Same size, different bytes (CR LF vs LF) are not duplicates | `dupfind F6` | stdout equals block T-08; exit 0 | A-02 |
| T-09 | 5 MiB files; last byte differs in one | `dupfind F7` | stdout equals block T-09; exit 0 | A-03 |
| T-10 | No arguments | `dupfind` | stdout empty; stderr line 1 `error: missing FOLDER`, line 2 `usage: dupfind [--apply] FOLDER`; exit 2 | A-13, A-16 |
| T-11 | Unknown option | `dupfind --bogus F1` | stderr line 1 `error: unknown option --bogus`; exit 2; nothing deleted | A-16 |
| T-12 | Folder missing | `dupfind no-such-dir` | stdout empty; stderr starts `error: cannot read folder no-such-dir: `; exit 2 | A-08, A-13 |
| T-13 | FOLDER is a file | `dupfind a.txt` (a regular file) | stderr `error: not a folder: a.txt`; exit 2 | A-16 |
| T-14 | Help | `dupfind --help` | stdout equals the three usage lines; exit 0 | A-12 |
| T-15 | Extra changed after the report (same size) | scan and group F1; overwrite `my docs/b.txt` with `HELLO`; `delete_extras` | `my docs/c.txt` deleted; `my docs/b.txt` kept with `HELLO`; stderr `warning: not deleted my docs/b.txt: content changed`; D=1, F=1 | A-11 |
| T-16 | Keeper changed after the report | scan and group F1; overwrite `a.txt` with `HELLO`; `delete_extras` | nothing deleted; two stderr lines `warning: not deleted my docs/b.txt: content changed` and the same for `my docs/c.txt`; D=0, F=2 | A-11 |
| T-17 | Extra removed after the report | scan and group F1; delete `my docs/b.txt`; `delete_extras` | `warning: not deleted my docs/b.txt: file is gone`; `my docs/c.txt` deleted; D=1, F=1 | A-11 |
| T-18 | Symlinks are ignored (Linux) | F1 plus symlink `link.txt` to `a.txt` and symlink `dirlink` to `my docs`; `dupfind F1` | stdout equals block T-01; exit 0 | RS-05 |
| T-19 | Non-UTF-8 file name (Linux) | `dupfind --apply F8` | stdout equals block T-19; exit 0; the file with byte FF in its name is gone from disk; `a.txt` remains | RS-02 |
| T-20 | Unreadable file (Linux, not root) | `dupfind F9` | stdout equals block T-20; stderr one line starting `warning: skipped locked.txt: `; exit 1 | A-08 |
| T-21 | Two runs give identical bytes | `dupfind F4` twice | both stdout outputs equal block T-05 byte for byte | A-05 |
| T-22 | Report cannot be written (Linux) | `dupfind --apply F1` with stdout sent to `/dev/full` | stderr starts `error: cannot write report: `; exit 2; all 5 files still exist | A-12, RS-01 |
| T-23 | Deletion fails: folder is read-only (Linux, not root) | `my docs` set to mode 555; `dupfind --apply F1` | stdout equals block T-23; stderr two lines starting `warning: not deleted my docs/b.txt: ` and `warning: not deleted my docs/c.txt: `; exit 1 | A-08, A-09, RS-01 |
| T-24 | Wasted bytes beyond u64 | `wasted_bytes(3, 18446744073709551615)`, then `human_size` of the result | `36893488147419103230`, then `33554432.0 TiB` | RS-04 |
| T-25 | Folder nested deeper than the limit | `dupfind F10` | stdout equals block T-25; stderr one line `warning: skipped REL: too deep (limit 64)` where REL is 65 `d` segments joined by `/`; exit 1 | RS-05 |
| T-26 | Hard-linked pair (Linux) | `dupfind --apply F11` | stdout equals block T-26; exit 0; `a.txt` still holds `hello`; `h.txt` is gone | RS-05 |

Expected stdout blocks.

Block T-01:

```text
files scanned: 5
read errors: 0
duplicate groups: 1
extra copies: 2
wasted space: 10 bytes (10 B)

group 1: 3 copies, 5 bytes each (5 B), 10 bytes wasted (10 B)
  keep   a.txt
  extra  my docs/b.txt
  extra  my docs/c.txt

dry run: nothing deleted. Rerun with --apply to delete 2 extra copies.
```

Block T-02:

```text
files scanned: 5
read errors: 0
duplicate groups: 1
extra copies: 2
wasted space: 10 bytes (10 B)

group 1: 3 copies, 5 bytes each (5 B), 10 bytes wasted (10 B)
  keep   a.txt
  extra  my docs/b.txt
  extra  my docs/c.txt

deleted my docs/b.txt
deleted my docs/c.txt
deleted: 2, failed: 0, freed: 10 bytes (10 B)
```

Block T-03:

```text
files scanned: 0
read errors: 0
duplicate groups: 0
extra copies: 0
wasted space: 0 bytes (0 B)

no duplicates found
```

Block T-04 (same as T-03 except the first line):

```text
files scanned: 2
read errors: 0
duplicate groups: 0
extra copies: 0
wasted space: 0 bytes (0 B)

no duplicates found
```

Block T-05:

```text
files scanned: 4
read errors: 0
duplicate groups: 2
extra copies: 2
wasted space: 2049 bytes (2.0 KiB)

group 1: 2 copies, 2048 bytes each (2.0 KiB), 2048 bytes wasted (2.0 KiB)
  keep   big1.bin
  extra  big2.bin
group 2: 2 copies, 1 bytes each (1 B), 1 bytes wasted (1 B)
  keep   x1.bin
  extra  x2.bin

dry run: nothing deleted. Rerun with --apply to delete 2 extra copies.
```

Block T-06:

```text
files scanned: 4
read errors: 0
duplicate groups: 2
extra copies: 2
wasted space: 4 bytes (4 B)

group 1: 2 copies, 2 bytes each (2 B), 2 bytes wasted (2 B)
  keep   p.txt
  extra  q.txt
group 2: 2 copies, 2 bytes each (2 B), 2 bytes wasted (2 B)
  keep   r.txt
  extra  s.txt

dry run: nothing deleted. Rerun with --apply to delete 2 extra copies.
```

Block T-08:

```text
files scanned: 2
read errors: 0
duplicate groups: 0
extra copies: 0
wasted space: 0 bytes (0 B)

no duplicates found
```

Block T-09:

```text
files scanned: 3
read errors: 0
duplicate groups: 1
extra copies: 1
wasted space: 5242880 bytes (5.0 MiB)

group 1: 2 copies, 5242880 bytes each (5.0 MiB), 5242880 bytes wasted (5.0 MiB)
  keep   big1.bin
  extra  big2.bin

dry run: nothing deleted. Rerun with --apply to delete 1 extra copies.
```

Block T-19 (the character after `zz` is U+FFFD):

```text
files scanned: 2
read errors: 0
duplicate groups: 1
extra copies: 1
wasted space: 5 bytes (5 B)

group 1: 2 copies, 5 bytes each (5 B), 5 bytes wasted (5 B)
  keep   a.txt
  extra  zz�.txt

deleted zz�.txt
deleted: 1, failed: 0, freed: 5 bytes (5 B)
```

Block T-20:

```text
files scanned: 3
read errors: 1
duplicate groups: 1
extra copies: 1
wasted space: 5 bytes (5 B)

group 1: 2 copies, 5 bytes each (5 B), 5 bytes wasted (5 B)
  keep   a.txt
  extra  b.txt

dry run: nothing deleted. Rerun with --apply to delete 1 extra copies.
```

Block T-23:

```text
files scanned: 5
read errors: 0
duplicate groups: 1
extra copies: 2
wasted space: 10 bytes (10 B)

group 1: 3 copies, 5 bytes each (5 B), 10 bytes wasted (10 B)
  keep   a.txt
  extra  my docs/b.txt
  extra  my docs/c.txt

deleted: 0, failed: 2, freed: 0 bytes (0 B)
```

Block T-25:

```text
files scanned: 1
read errors: 1
duplicate groups: 0
extra copies: 0
wasted space: 0 bytes (0 B)

no duplicates found
```

Block T-26:

```text
files scanned: 2
read errors: 0
duplicate groups: 1
extra copies: 1
wasted space: 5 bytes (5 B)

group 1: 2 copies, 5 bytes each (5 B), 5 bytes wasted (5 B)
  keep   a.txt
  extra  h.txt

deleted h.txt
deleted: 1, failed: 0, freed: 5 bytes (5 B)
```

## 8. Assumptions and escalations

Answers to the Step 1 questions. The user is not available, so the defaults apply.

- [ASSUMED] Q1 Which copy is kept? Default: the first path in byte order of the relative path. If wrong: change the keeper rule in section 5 step 8 and tests T-01, T-02.
- [ASSUMED] Q2 Delete permanently or send to the Recycle Bin or Trash? Default: permanent delete with `remove_file`. If wrong: a crate or OS call is needed, and the "standard library only" rule changes.
- [ASSUMED] Q3 Scan subfolders and follow symlinks? Default: scan subfolders; ignore symlinks. If wrong: section 5 step 3 and RS-05 change.
- [ASSUMED] Q4 Are zero-byte files duplicates? Default: ignored, they waste no space. If wrong: section 5 step 4 changes.
- [ASSUMED] Q5 Exit code when duplicates are found? Default: 0, because the tool reports and does not check. If wrong: section 4 exit table changes.
- [ASSUMED] Rust 1.87.0 is the toolchain because it is installed on the author's machine; any newer stable Rust should work.
- [ASSUMED] `DefaultHasher` is enough to narrow candidates because every group is confirmed by byte comparison. If speed is poor on real data, a faster hash crate could replace it.
- [ASSUMED] Sizes in the report use binary units (1 KiB = 1024 bytes).
- [ASSUMED] A read-only file on Windows is not deleted; the tool does not clear the attribute.
- [ASSUMED] Empty folders left by deletions stay.
- [ASSUMED] Windows paths longer than 260 characters are not tested.
- [ASSUMED] Linux and Windows x86_64 are the only targets.
- [ASSUMED] Hard links are not detected, because stable Rust has no Windows file identity API. The wasted-space figure is then an upper bound. If wrong: a Unix-only device and inode check is needed.
- [ASSUMED] Folders deeper than 64 levels are skipped with a warning. If wrong: raise the limit in section 5 step 3 and test T-25.
- [ASSUMED] Scale target is 1,000,000 files and 10 TiB. Not measured.

## 9. Self-check ledger

| ID | Edge case | Status | Where (section / test) | Patch or reason |
|---|---|---|---|---|
| A-01 | Empty input | Handled | §5, T-03, T-04 | Empty folder and 0-byte files both give exit 0. |
| A-02 | Encoding and line endings | Handled | §4, T-08 | Files are compared as bytes, so CR LF differs from LF. Output is UTF-8 with LF. |
| A-03 | Very large inputs | Patched | §5, T-09 | Added the scale target, chunked reads and memory bound. |
| A-04 | Duplicates and key collisions | Handled | §5, T-01 | Key is size, then hash, then byte equality; the first path in order is kept. |
| A-05 | Deterministic output order | Handled | §5, T-05, T-06, T-21 | Sort by wasted bytes, then kept path. |
| A-06 | Idempotent rerun | N/A | | The tool writes no output file; only stdout. A rerun after --apply finds fewer or no duplicates. |
| A-07 | Paths | Patched | §5, T-01 | Added: relative FOLDER resolved against the current directory, case-sensitive sort, `/` in the report. T-01 has a space in a folder name. |
| A-08 | Permissions | Patched | §5, T-12, T-20, T-23 | Added T-23 for a failed deletion; unreadable entries are warnings and exit 1. |
| A-09 | Partial failure | Patched | §6, T-15 | Added: deletions are independent, no temp files, rerun finishes the job. T-15 shows one failure does not stop the others. |
| A-10 | Destructive actions default to dry run | Handled | §4, T-01 | Nothing is deleted without --apply; the dry run prints the extra lines. |
| A-11 | Check-then-act drift | Handled | §5, T-15, T-16, T-17 | Six checks run right before each deletion. |
| A-12 | Streams | Patched | §4, T-22 | Added: report flushed before deletion; a stdout failure exits 2 and deletes nothing. |
| A-13 | Exit codes | Handled | §4, T-10, T-20 | Table of 0, 1, 2. |
| A-14 | Dates and time zones | N/A | | The tool never reads or prints a date or time. |
| A-15 | Secrets | N/A | | The tool uses no key, token or password and reads no environment variable. |
| A-16 | Input validation at the trust boundary | Handled | §4, T-10, T-11, T-13 | Each bad argument names the argument. |
| RS-01 | Error handling | Patched | §3, T-22 | Added: no unwrap or expect, `DupError` maps to exit 2, counts map to exit 1. |
| RS-02 | Non-UTF-8 paths | Patched | §5, T-19 | Added: file system calls use `PathBuf` and `OsString`; names are lossy only for display and sorting. |
| RS-03 | Deterministic output | Patched | §5, T-21 | Added: `BTreeMap` for groups and buckets; worker results restored to input order. |
| RS-04 | Integer math | Patched | §3, T-24 | Draft used `u64` totals. Now `u128` for totals and `human_size`; no narrowing `as`. |
| RS-05 | Links and loops | Patched | §5, T-18, T-25, T-26 | Added: symlinks ignored, hard links not detected (assumed), depth limit 64. |
| RS-06 | Rounding | Handled | §5, T-07 | Integer half-up; 1280 bytes gives 1.3 KiB, which half-even would not. |

## 10. Hand-off prompt

````text
## Role and goal
You are a coding agent. Build dupfind, a single-binary Rust command-line tool for Windows and Linux that finds files with identical content in one folder, prints a report of the groups and the space they waste, and deletes the extra copies only when the user passes --apply.

## Stack and constraints
- Language and version: Rust 1.87.0 stable, edition 2021.
- Allowed dependencies: standard library only. Do not add crates.
- Data rules: synthetic data only. Never read or ask for subject-level data (patient rows, real .sas7bdat or .xpt contents, listings). Use made-up files such as hello in a temporary folder. Never run dupfind on any real folder of the user.
- Do not change files outside the new folder dupfind/.

## Spec
The file .github/skills/req-to-spec/examples/general-duplicate-file-finder.md is the source of truth. Read it completely before you write code. If this prompt and the spec disagree, stop and ask.

## Steps
1. Scaffold the project as described in spec section 2.
2. Write failing tests first, one per test vector in spec section 7 (T-01 to T-26), using the exact inputs and expected outputs. Tests marked Linux or not root are skipped on Windows or when run as root.
3. Run the tests and confirm they fail for the expected reason.
4. Implement until the tests pass. Make the smallest change that works.
5. Run every command listed under Done when.

## Stop and ask
Do not guess these. Stop and ask the user, quoting the item:
None

## Done when
All of these exit 0, and you report the command output in your reply:
- cargo test
- cargo build --release
````
