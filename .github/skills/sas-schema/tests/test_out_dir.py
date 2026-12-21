import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "scripts"))

from portable_sas_schema import cli


class _FakeAnalyzer:
    """Returns one canned result per file given to it; never reads a file."""

    def __init__(self, files):
        self._files = files

    async def analyze_folder(self, folder_path, recursive, max_files, ctx):
        results = [
            {"success": True, "file_path": str(f), "row_count": 3, "columns": []}
            for f in self._files
        ]
        return {
            "success": True,
            "folder_path": folder_path,
            "successful_analyses": len(results),
            "failed_analyses": 0,
            "results": results,
        }

    async def analyze_file(self, path, ctx):
        return {"success": True, "file_path": path}


def _make_data(tmp_path, monkeypatch, rel_files=("dm.sas7bdat",)):
    data = tmp_path / "data"
    files = []
    for rel in rel_files:
        f = data / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(b"")
        files.append(f)
    monkeypatch.setattr(cli, "_create_analyzer", lambda **kw: _FakeAnalyzer(files))
    return data


def _run(argv):
    args = cli._build_parser().parse_args(argv)
    return args.func(args)


def _all_files(root):
    return sorted(
        os.path.relpath(os.path.join(d, n), str(root)).replace(os.sep, "/")
        for d, _, names in os.walk(str(root))
        for n in names
    )


def test_json_lands_in_out_dir_with_mirrored_subfolders(tmp_path, monkeypatch):
    data = _make_data(tmp_path, monkeypatch, ("a/dm.sas7bdat", "b/dm.sas7bdat"))
    out = tmp_path / "out"

    code = _run(["analyze", str(data), "--recursive", "--out-dir", str(out)])

    assert code == 0
    assert _all_files(out) == ["a/dm.json", "b/dm.json"]
    assert json.loads((out / "a" / "dm.json").read_text(encoding="utf-8"))["success"] is True


def test_nothing_written_in_data_folder(tmp_path, monkeypatch):
    data = _make_data(tmp_path, monkeypatch)

    _run(["analyze", str(data), "--out-dir", str(tmp_path / "out")])

    assert _all_files(data) == ["dm.sas7bdat"]


def test_out_dir_created_with_parents_when_missing(tmp_path, monkeypatch):
    data = _make_data(tmp_path, monkeypatch)
    out = tmp_path / "x" / "y" / "out"

    assert _run(["analyze", str(data), "--out-dir", str(out)]) == 0
    assert (out / "dm.json").is_file()


def test_default_out_dir_is_sas_schema_out_under_cwd(tmp_path, monkeypatch, capsys):
    data = _make_data(tmp_path, monkeypatch)
    work = tmp_path / "work"
    work.mkdir()
    monkeypatch.chdir(work)

    assert _run(["analyze", str(data)]) == 0

    assert (work / "sas-schema-out" / "dm.json").is_file()
    assert _all_files(data) == ["dm.sas7bdat"]
    summary = json.loads(capsys.readouterr().out)
    assert summary["out_dir"] == str((work / "sas-schema-out").resolve())


def test_summary_has_absolute_out_dir(tmp_path, monkeypatch, capsys):
    data = _make_data(tmp_path, monkeypatch)
    out = tmp_path / "out"

    _run(["analyze", str(data), "--out-dir", str(out)])

    summary = json.loads(capsys.readouterr().out)
    assert summary["out_dir"] == str(out.resolve())
    assert os.path.isabs(summary["out_dir"])
    assert summary["json_files_written"] == 1


def test_out_dir_inside_data_folder_is_refused(tmp_path, monkeypatch, capsys):
    data = _make_data(tmp_path, monkeypatch)

    code = _run(["analyze", str(data), "--out-dir", str(data / "json")])

    captured = capsys.readouterr()
    assert code == 2
    assert captured.err.strip()
    assert json.loads(captured.out)["success"] is False
    assert _all_files(data) == ["dm.sas7bdat"]


def test_out_dir_equal_to_data_folder_is_refused(tmp_path, monkeypatch, capsys):
    data = _make_data(tmp_path, monkeypatch)

    assert _run(["analyze", str(data), "--out-dir", str(data)]) == 2
    assert json.loads(capsys.readouterr().out)["success"] is False
    assert _all_files(data) == ["dm.sas7bdat"]


def test_default_out_dir_refused_when_cwd_is_data_folder(tmp_path, monkeypatch, capsys):
    data = _make_data(tmp_path, monkeypatch)
    monkeypatch.chdir(data)

    assert _run(["analyze", "."]) == 2
    assert json.loads(capsys.readouterr().out)["success"] is False
    assert _all_files(data) == ["dm.sas7bdat"]


def test_refusal_happens_before_analyzer_is_created(tmp_path, monkeypatch):
    data = _make_data(tmp_path, monkeypatch)

    def boom(**kw):
        raise AssertionError("analyzer must not be created")

    monkeypatch.setattr(cli, "_create_analyzer", boom)

    assert _run(["analyze", str(data), "--out-dir", str(data / "o")]) == 2


def test_out_dir_with_single_file_errors(tmp_path, monkeypatch, capsys):
    data = _make_data(tmp_path, monkeypatch)

    code = _run(["analyze", str(data / "dm.sas7bdat"), "--out-dir", str(tmp_path / "out")])

    captured = capsys.readouterr()
    assert code == 2
    assert captured.err.strip()
    assert json.loads(captured.out)["success"] is False
    assert not (tmp_path / "out").exists()


def test_never_writes_into_data_folder_via_mirrored_path(tmp_path, monkeypatch, capsys):
    # out-dir is the data folder's parent and a subfolder repeats the data folder's name
    data = _make_data(tmp_path, monkeypatch, ("data/dm.sas7bdat",))
    monkeypatch.chdir(tmp_path)

    code = _run(["analyze", str(data), "--out-dir", str(tmp_path)])
    summary = json.loads(capsys.readouterr().out)

    assert code != 0
    assert (summary["successful_analyses"], summary["failed_analyses"], summary["refused_writes"]) == (1, 0, 1)
    assert _all_files(data) == ["data/dm.sas7bdat"]


def test_out_dir_created_even_when_no_files(tmp_path, monkeypatch):
    _make_data(tmp_path, monkeypatch, ())
    (tmp_path / "data").mkdir()
    out = tmp_path / "new" / "out"

    assert _run(["analyze", str(tmp_path / "data"), "--out-dir", str(out)]) == 0
    assert out.is_dir()


def test_empty_out_dir_with_single_file_is_refused(tmp_path, monkeypatch):
    data = _make_data(tmp_path, monkeypatch)

    assert _run(["analyze", str(data / "dm.sas7bdat"), "--out-dir="]) == 2


def test_batch_on_a_regular_file_is_refused(tmp_path, monkeypatch, capsys):
    data = _make_data(tmp_path, monkeypatch)
    out = tmp_path / "out"

    code = _run(["analyze", str(data / "dm.sas7bdat"), "--batch", "--recursive", "--out-dir", str(out)])

    assert code == 2
    assert json.loads(capsys.readouterr().out)["success"] is False
    assert not out.exists()


def test_refusal_json_names_no_path(tmp_path, monkeypatch, capsys):
    data = _make_data(tmp_path, monkeypatch)

    _run(["analyze", str(data), "--out-dir", str(data / "json")])

    error = json.loads(capsys.readouterr().out)["error"]
    assert str(tmp_path) not in error and "json" not in error


def test_schema_only_summary_keeps_folder_names_only(tmp_path, monkeypatch, capsys):
    data = _make_data(tmp_path, monkeypatch)
    out = tmp_path / "out"

    assert _run(["analyze", str(data), "--out-dir", str(out), "--schema-only"]) == 0

    text = capsys.readouterr().out
    summary = json.loads(text)
    assert (summary["folder_path"], summary["out_dir"], summary["schema_only"]) == ("data", "out", True)
    assert str(tmp_path) not in text


def test_hard_link_in_out_dir_does_not_overwrite_data(tmp_path, monkeypatch):
    data = _make_data(tmp_path, monkeypatch)
    keep = data / "keep.txt"
    keep.write_text("made-up data", encoding="utf-8")
    out = tmp_path / "out"
    out.mkdir()
    os.link(str(keep), str(out / "dm.json"))

    assert _run(["analyze", str(data), "--out-dir", str(out)]) == 0

    assert keep.read_text(encoding="utf-8") == "made-up data"
    assert json.loads((out / "dm.json").read_text(encoding="utf-8"))["success"] is True


def test_guard_and_scan_use_the_same_folder_through_symlink_dotdot(tmp_path, monkeypatch):
    # /work/alias -> /archive/nested; "alias/.." is /archive to the OS but /work to normpath
    archive = tmp_path / "archive"
    (archive / "nested").mkdir(parents=True)
    (archive / "dm.sas7bdat").write_bytes(b"")
    work = tmp_path / "work"
    work.mkdir()
    try:
        os.symlink(str(archive / "nested"), str(work / "alias"), target_is_directory=True)
    except (OSError, NotImplementedError):
        import pytest
        pytest.skip("symlinks not available")
    seen = []

    class _Recorder(_FakeAnalyzer):
        async def analyze_folder(self, folder_path, recursive, max_files, ctx):
            seen.append(folder_path)
            return await super().analyze_folder(folder_path, recursive, max_files, ctx)

    monkeypatch.setattr(cli, "_create_analyzer", lambda **kw: _Recorder([archive / "dm.sas7bdat"]))

    assert _run(["analyze", str(work / "alias") + os.sep + "..", "--out-dir", str(work / "out")]) == 0
    assert seen == [str(archive.resolve())]
