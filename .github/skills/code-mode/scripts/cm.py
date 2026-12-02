#!/usr/bin/env python3
"""Code Mode runtime (`cm.py`) — batch local/web/file probes with bounded context output.

Provides Codex-style programmatic batching, file/PDF/XLSX slicing, clean web extraction,
and a persistent disk-backed scratchpad (`store`/`load`) with hard stdout budgeting so raw
payloads stay out of the LLM context window.
"""
from __future__ import annotations

import argparse
import ast
import concurrent.futures
import hashlib
import html as html_lib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from contextlib import redirect_stdout
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Iterable, Sequence

# Ensure UTF-8 stdout on Windows terminals
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
if hasattr(sys.stderr, "reconfigure"):
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

DEFAULT_BUDGET = 6000
DEFAULT_WORKERS = 8


# ── Persistent Scratchpad (store / load) ──────────────────────────────────────

def _store_dir(session: str | None = None) -> Path:
    sess = session or os.environ.get("CM_SESSION") or "default"
    safe = re.sub(r"[^a-zA-Z0-9._-]+", "_", sess)[:64] or "default"
    root = Path(tempfile.gettempdir()) / "code-mode-store" / safe
    root.mkdir(parents=True, exist_ok=True)
    return root


def _key_path(key: str, session: str | None = None) -> Path:
    safe = re.sub(r"[^a-zA-Z0-9._-]+", "_", key)[:80]
    if not safe or safe != key:
        digest = hashlib.sha1(key.encode("utf-8")).hexdigest()[:8]
        safe = f"{safe or 'k'}_{digest}"
    return _store_dir(session) / f"{safe}.json"


def store(key: str, value: Any, session: str | None = None) -> str:
    """Save arbitrary JSON-serializable (or text) payload to disk scratchpad."""
    p = _key_path(key, session)
    payload = {"key": key, "ts": round(time.time(), 2), "value": value}
    try:
        p.write_text(json.dumps(payload, ensure_ascii=False, default=str), encoding="utf-8")
    except Exception:
        p.write_text(json.dumps({"key": key, "ts": round(time.time(), 2), "value": str(value)}, ensure_ascii=False), encoding="utf-8")
    return key


def load(key: str, default: Any = None, session: str | None = None) -> Any:
    """Load a previously stored payload from disk scratchpad."""
    p = _key_path(key, session)
    if not p.exists():
        return default
    try:
        return json.loads(p.read_text(encoding="utf-8")).get("value", default)
    except Exception:
        return default


def list_store(session: str | None = None) -> list[dict[str, Any]]:
    """List keys and byte sizes currently saved in the scratchpad."""
    d = _store_dir(session)
    rows = []
    for p in sorted(d.glob("*.json"), key=lambda x: x.stat().st_mtime, reverse=True):
        try:
            meta = json.loads(p.read_text(encoding="utf-8"))
            rows.append({"key": meta.get("key", p.stem), "bytes": p.stat().st_size, "path": str(p)})
        except Exception:
            rows.append({"key": p.stem, "bytes": p.stat().st_size, "path": str(p)})
    return rows


# ── Bounded Output Helper (emit) ──────────────────────────────────────────────

def _format_obj(data: Any) -> str:
    if isinstance(data, str):
        return data
    return json.dumps(data, ensure_ascii=False, indent=2, default=str)


def emit(data: Any, max_chars: int = 4000, store_key: str | None = None) -> str:
    """Print `data` up to `max_chars`. On overflow, save full payload to `store()`."""
    txt = _format_obj(data)
    if len(txt) <= max_chars:
        print(txt)
        return txt
    key = store_key or f"overflow_{int(time.time() * 1000) % 1000000}"
    store(key, data)
    head = txt[: max(200, max_chars - 240)].rstrip()
    msg = (
        f"{head}\n\n"
        f"... [truncated: showed {len(head):,}/{len(txt):,} chars; "
        f"full payload saved to store('{key}') — retrieve slice with load('{key}')]"
    )
    print(msg)
    return msg


# ── Parallel Shell Batch Runner ───────────────────────────────────────────────

def _run_one_cmd(cmd: str, cwd: str | None, timeout: int, max_chars: int) -> dict[str, Any]:
    t0 = time.perf_counter()
    try:
        p = subprocess.run(
            cmd,
            shell=True,
            cwd=cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
        raw = p.stdout + (("\n[stderr]\n" + p.stderr) if p.stderr.strip() else "")
        rc = p.returncode
    except subprocess.TimeoutExpired:
        raw = f"[timeout after {timeout}s]"
        rc = -1
    except Exception as e:
        raw = f"[error: {e}]"
        rc = -1
    dt = round(time.perf_counter() - t0, 2)
    truncated = len(raw) > max_chars
    skey = None
    out = raw
    if truncated:
        skey = f"cmd_{hashlib.sha1(f'{cmd}:{time.time()}'.encode()).hexdigest()[:8]}"
        store(skey, raw)
        out = raw[:max_chars].rstrip() + f"\n... [+{len(raw) - max_chars:,} chars in store('{skey}')]"
    return {
        "cmd": cmd,
        "rc": rc,
        "sec": dt,
        "chars": len(raw),
        "truncated": truncated,
        "store_key": skey,
        "out": out,
    }


def batch(
    cmds: Sequence[str],
    cwd: str | None = None,
    timeout: int = 30,
    max_chars: int = 1200,
    workers: int = DEFAULT_WORKERS,
) -> list[dict[str, Any]]:
    """Run multiple shell commands concurrently and return bounded results in input order."""
    if not cmds:
        return []
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(workers, len(cmds))) as ex:
        futs = [ex.submit(_run_one_cmd, c, cwd, timeout, max_chars) for c in cmds]
        return [f.result() for f in futs]


# ── Fast Search (rg with pure-Python fallback) ────────────────────────────────

def rg(
    pattern: str,
    path: str = ".",
    glob: str | None = None,
    max_matches: int = 60,
    ignore_case: bool = False,
) -> list[str]:
    """Search files with ripgrep (or Python regex fallback), returning compact `file:line: text`."""
    rg_bin = shutil.which("rg")
    if rg_bin:
        args = [rg_bin, "-n", "--no-heading", "--color=never"]
        if ignore_case:
            args.append("-i")
        if glob:
            args.extend(["-g", glob])
        args.extend(["--", pattern, path])
        try:
            p = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30)
            lines = [ln[:220] for ln in p.stdout.splitlines() if ln.strip()]
            return lines[:max_matches]
        except Exception:
            pass
    # Pure Python fallback
    flags = re.IGNORECASE if ignore_case else 0
    rx = re.compile(pattern, flags)
    root = Path(path)
    files = [root] if root.is_file() else list(root.rglob(glob or "*"))
    hits: list[str] = []
    skip_dirs = {".git", "node_modules", ".venv", "__pycache__", "dist", "build"}
    for fp in files:
        if not fp.is_file() or any(part in skip_dirs for part in fp.parts):
            continue
        try:
            if fp.stat().st_size > 2_000_000:
                continue
            for idx, ln in enumerate(fp.read_text(encoding="utf-8", errors="ignore").splitlines(), 1):
                if rx.search(ln):
                    hits.append(f"{fp}:{idx}: {ln.strip()[:180]}")
                    if len(hits) >= max_matches:
                        return hits
        except Exception:
            continue
    return hits


# ── Structural Outline & File Slicing ─────────────────────────────────────────

def _outline_python(text: str) -> list[str]:
    tree = ast.parse(text)
    out: list[str] = []
    for node in tree.body:
        if isinstance(node, ast.ClassDef):
            end = getattr(node, "end_lineno", node.lineno)
            out.append(f"L{node.lineno}-{end}: class {node.name}")
            for item in node.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    i_end = getattr(item, "end_lineno", item.lineno)
                    args = [a.arg for a in item.args.args]
                    prefix = "async def" if isinstance(item, ast.AsyncFunctionDef) else "def"
                    out.append(f"  L{item.lineno}-{i_end}: {prefix} {item.name}({', '.join(args[:6])})")
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            end = getattr(node, "end_lineno", node.lineno)
            args = [a.arg for a in node.args.args]
            prefix = "async def" if isinstance(node, ast.AsyncFunctionDef) else "def"
            out.append(f"L{node.lineno}-{end}: {prefix} {node.name}({', '.join(args[:6])})")
    return out


def _outline_regex(text: str, ext: str) -> list[str]:
    out: list[str] = []
    lines = text.splitlines()
    if ext in (".md", ".mdx"):
        pat = re.compile(r"^(#{1,4})\s+(.+)$")
    elif ext in (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"):
        pat = re.compile(
            r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+\w+|class\s+\w+|interface\s+\w+|type\s+\w+\s*=|const\s+\w+\s*=\s*(?:async\s*)?(?:\(|[a-zA-Z0-9_]+\s*=>|workflow\(|Schema\.))"
        )
    elif ext in (".ps1", ".psm1"):
        pat = re.compile(r"^\s*(?:function|filter|class)\s+[\w-]+", re.I)
    elif ext in (".go", ".rs", ".java", ".cs"):
        pat = re.compile(r"^\s*(?:pub\s+)?(?:export\s+)?(?:async\s+)?(?:func|fn|struct|enum|trait|impl|class|interface)\s+\w+")
    else:
        pat = re.compile(r"^(?:#{1,3}\s+\S|\[[^\]]+\]|\s*(?:def|class|function)\s+\w+)")
    for idx, ln in enumerate(lines, 1):
        if pat.search(ln):
            out.append(f"L{idx}: {ln.strip()[:120]}")
    return out


def outline(paths: str | Sequence[str], max_symbols: int = 80) -> dict[str, Any]:
    """Return compact structural outlines (symbols, headings, JSON keys, line counts) for 1+ files."""
    if isinstance(paths, str):
        paths = [paths]
    result: dict[str, Any] = {}
    for raw_p in paths:
        p = Path(raw_p)
        if not p.exists():
            result[raw_p] = {"error": "not found"}
            continue
        if p.is_dir():
            files = sorted(str(x) for x in p.rglob("*") if x.is_file() and ".git" not in x.parts and "node_modules" not in x.parts)
            result[raw_p] = {"type": "dir", "file_count": len(files), "sample": files[:40]}
            continue
        size = p.stat().st_size
        ext = p.suffix.lower()
        if ext == ".pdf":
            result[raw_p] = pdf_toc(raw_p)
            continue
        if ext in (".xlsx", ".xlsm"):
            result[raw_p] = xlsx_overview(raw_p)
            continue
        text = p.read_text(encoding="utf-8", errors="ignore")
        n_lines = text.count("\n") + (1 if text else 0)
        if ext == ".json":
            try:
                obj = json.loads(text)
                if isinstance(obj, dict):
                    shape = {k: type(v).__name__ + (f"[{len(v)}]" if isinstance(v, (list, dict, str)) else "") for k, v in list(obj.items())[:40]}
                elif isinstance(obj, list):
                    first = list(obj[0].keys())[:20] if obj and isinstance(obj[0], dict) else type(obj[0]).__name__ if obj else "empty"
                    shape = {"list_len": len(obj), "item_shape": first}
                else:
                    shape = type(obj).__name__
                result[raw_p] = {"lines": n_lines, "bytes": size, "json_shape": shape}
                continue
            except Exception:
                pass
        if ext == ".py":
            try:
                syms = _outline_python(text)
            except SyntaxError:
                syms = _outline_regex(text, ext)
        else:
            syms = _outline_regex(text, ext)
        result[raw_p] = {
            "lines": n_lines,
            "bytes": size,
            "symbols_total": len(syms),
            "symbols": syms[:max_symbols],
        }
    return result


def read_slice(
    path: str,
    start: int = 1,
    end: int | None = None,
    pattern: str | None = None,
    context: int = 3,
    before: int | None = None,
    after: int | None = None,
    max_lines: int = 120,
) -> dict[str, Any]:
    """Read only an exact line slice or pattern-matched hunks from a file."""
    p = Path(path)
    if not p.exists():
        return {"path": path, "error": "not found"}
    lines = p.read_text(encoding="utf-8", errors="ignore").splitlines()
    total = len(lines)
    if pattern:
        rx = re.compile(pattern, re.IGNORECASE)
        matched_idx = [i for i, ln in enumerate(lines) if rx.search(ln)]
        ctx_b = context if before is None else before
        ctx_a = context if after is None else after
        ranges: list[tuple[int, int]] = []
        for idx in matched_idx:
            s = max(0, idx - ctx_b)
            e = min(total, idx + ctx_a + 1)
            if ranges and s <= ranges[-1][1]:
                ranges[-1] = (ranges[-1][0], max(ranges[-1][1], e))
            else:
                ranges.append((s, e))
        hunks: list[str] = []
        emitted = 0
        for s, e in ranges:
            if emitted >= max_lines:
                break
            take = min(e, s + (max_lines - emitted))
            chunk = "\n".join(f"{i + 1}: {lines[i]}" for i in range(s, take))
            hunks.append(chunk)
            emitted += take - s
        return {
            "path": path,
            "total_lines": total,
            "matches": len(matched_idx),
            "hunks": len(hunks),
            "content": "\n---\n".join(hunks),
        }
    s = max(1, start)
    e = min(total, end if end is not None else s + max_lines - 1)
    if e - s + 1 > max_lines:
        e = s + max_lines - 1
    body = "\n".join(f"{i}: {lines[i - 1]}" for i in range(s, e + 1))
    return {"path": path, "total_lines": total, "range": f"L{s}-L{e}", "content": body}


# ── Clean Web Fetch & Section Extraction ──────────────────────────────────────

class _FallbackHTMLText(HTMLParser):
    def __init__(self):
        super().__init__()
        self._skip = 0
        self._in_title = False
        self.title = ""
        self.parts: list[str] = []

    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        if t in ("script", "style", "noscript", "svg", "nav", "footer", "aside"):
            self._skip += 1
        elif t == "title":
            self._in_title = True
        elif t in ("h1", "h2", "h3", "h4"):
            self.parts.append(f"\n{'#' * int(t[1])} ")
        elif t in ("p", "div", "li", "tr", "br", "pre", "section", "article"):
            self.parts.append("\n")

    def handle_endtag(self, tag):
        t = tag.lower()
        if t in ("script", "style", "noscript", "svg", "nav", "footer", "aside") and self._skip > 0:
            self._skip -= 1
        elif t == "title":
            self._in_title = False

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        elif self._skip == 0:
            s = data.strip()
            if s:
                self.parts.append(s + " ")


def _html_to_clean_sections(raw_html: str) -> tuple[str, str]:
    try:
        from bs4 import BeautifulSoup  # type: ignore

        soup = BeautifulSoup(raw_html, "lxml" if _has_pkg("lxml") else "html.parser")
        title = (soup.title.string or "").strip() if soup.title and soup.title.string else ""
        for tag in soup(["script", "style", "noscript", "svg", "nav", "footer", "aside", "iframe"]):
            tag.decompose()
        main = soup.find("main") or soup.find("article") or soup.body or soup
        lines: list[str] = []
        for el in main.find_all(["h1", "h2", "h3", "h4", "p", "li", "pre", "tr"]):
            txt = " ".join(el.get_text(" ", strip=True).split())
            if not txt:
                continue
            if el.name in ("h1", "h2", "h3", "h4"):
                lines.append(f"\n{'#' * int(el.name[1])} {txt}")
            elif el.name == "pre":
                lines.append(f"```\n{el.get_text().strip()[:1200]}\n```")
            elif el.name == "li":
                lines.append(f"- {txt}")
            else:
                lines.append(txt)
        clean = "\n".join(lines)
        clean = re.sub(r"\n{3,}", "\n\n", clean).strip()
        return title, clean
    except Exception:
        p = _FallbackHTMLText()
        p.feed(raw_html)
        clean = re.sub(r"\n{3,}", "\n\n", html_lib.unescape("".join(p.parts))).strip()
        return p.title.strip(), clean


def _has_pkg(name: str) -> bool:
    try:
        __import__(name)
        return True
    except Exception:
        return False


def _filter_by_query(text: str, query: str, max_chars: int) -> str:
    terms = [t.lower() for t in re.findall(r"[a-zA-Z0-9_./-]{2,}", query)]
    if not terms:
        return text[:max_chars]
    # Split into heading sections or paragraph chunks
    blocks = re.split(r"\n(?=#{1,4}\s)", text)
    if len(blocks) <= 1:
        blocks = [b for b in text.split("\n\n") if b.strip()]
    scored = []
    for idx, blk in enumerate(blocks):
        low = blk.lower()
        score = sum(low.count(t) for t in terms) + 3 * sum(1 for t in terms if t in low)
        if score > 0:
            scored.append((score, idx, blk))
    if not scored:
        return text[:max_chars]
    scored.sort(key=lambda x: (-x[0], x[1]))
    picked: list[tuple[int, str]] = []
    used = 0
    for _, idx, blk in scored:
        if used + len(blk) > max_chars and picked:
            break
        picked.append((idx, blk[: max(400, max_chars - used)]))
        used += len(picked[-1][1]) + 2
        if used >= max_chars:
            break
    picked.sort(key=lambda x: x[0])
    return "\n\n".join(b for _, b in picked)


def _fetch_one(url: str, query: str | None, max_chars: int, timeout: int) -> dict[str, Any]:
    t0 = time.perf_counter()
    try:
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) CodeMode/1.0"},
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            ctype = resp.headers.get("Content-Type", "")
            raw = resp.read().decode("utf-8", errors="ignore")
    except Exception as e:
        return {"url": url, "error": str(e), "sec": round(time.perf_counter() - t0, 2)}

    raw_chars = len(raw)
    if "html" in ctype.lower() or raw.lstrip().startswith("<"):
        title, clean = _html_to_clean_sections(raw)
    else:
        title, clean = "", raw.strip()

    skey = f"web_{hashlib.sha1(url.encode()).hexdigest()[:8]}"
    store(skey, {"url": url, "title": title, "clean": clean})

    extracted = _filter_by_query(clean, query, max_chars) if query else clean[:max_chars]
    return {
        "url": url,
        "status": status,
        "title": title[:120],
        "sec": round(time.perf_counter() - t0, 2),
        "raw_chars": raw_chars,
        "clean_chars": len(clean),
        "returned_chars": len(extracted),
        "reduction_pct": round(100 * (1 - len(extracted) / max(1, raw_chars)), 1),
        "store_key": skey,
        "text": extracted,
    }


def fetch(
    urls: str | Sequence[str],
    query: str | None = None,
    max_chars: int = 2500,
    timeout: int = 20,
    workers: int = DEFAULT_WORKERS,
) -> list[dict[str, Any]]:
    """Fetch 1+ URLs concurrently, strip HTML boilerplate, optionally extract query-relevant sections."""
    url_list = [urls] if isinstance(urls, str) else list(urls)
    if not url_list:
        return []
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(workers, len(url_list))) as ex:
        futs = [ex.submit(_fetch_one, u, query, max_chars, timeout) for u in url_list]
        return [f.result() for f in futs]


# ── PDF & Spreadsheet File Slicing (from video's file-slicing section) ───────

def pdf_toc(path: str, preview_pages: int = 3) -> dict[str, Any]:
    """Inspect PDF page count, TOC, and short page previews (PyMuPDF -> pypdf -> pdfinfo/pdftotext)."""
    if _has_pkg("fitz"):
        import fitz  # type: ignore

        doc = fitz.open(path)
        toc = [{"level": lvl, "title": title, "page": pg} for lvl, title, pg in doc.get_toc()[:80]]
        previews = []
        for i in range(min(preview_pages, len(doc))):
            txt = " ".join(doc[i].get_text("text").split())[:350]
            previews.append({"page": i + 1, "preview": txt})
        info = {"path": path, "backend": "pymupdf", "pages": len(doc), "toc_entries": len(toc), "toc": toc, "first_pages": previews}
        doc.close()
        return info

    if _has_pkg("pypdf") or _has_pkg("PyPDF2"):
        mod = __import__("pypdf" if _has_pkg("pypdf") else "PyPDF2")
        reader = mod.PdfReader(path)
        previews = []
        for i in range(min(preview_pages, len(reader.pages))):
            txt = " ".join((reader.pages[i].extract_text() or "").split())[:350]
            previews.append({"page": i + 1, "preview": txt})
        return {"path": path, "backend": mod.__name__, "pages": len(reader.pages), "toc_entries": 0, "toc": [], "first_pages": previews}

    pdfinfo = shutil.which("pdfinfo")
    pdftotext = shutil.which("pdftotext")
    if pdfinfo and pdftotext:
        meta = subprocess.run([pdfinfo, path], capture_output=True, text=True, errors="replace", timeout=20).stdout
        m = re.search(r"Pages:\s+(\d+)", meta)
        pages = int(m.group(1)) if m else 0
        previews = []
        for pg in range(1, min(preview_pages, pages) + 1):
            t = subprocess.run([pdftotext, "-f", str(pg), "-l", str(pg), path, "-"], capture_output=True, text=True, errors="replace", timeout=20).stdout
            previews.append({"page": pg, "preview": " ".join(t.split())[:350]})
        return {"path": path, "backend": "poppler", "pages": pages, "toc_entries": 0, "toc": [], "first_pages": previews}

    return {
        "path": path,
        "error": "No PDF backend available. Install user-scoped `pip install --user pymupdf` (or `pypdf`), or use system `poppler-utils` (`pdfinfo`/`pdftotext`).",
    }


def pdf_slice(
    path: str,
    pages: Sequence[int],
    render_dir: str | None = None,
    dpi: int = 150,
    max_chars_per_page: int = 3000,
) -> dict[str, Any]:
    """Extract text (and optionally render PNGs with PyMuPDF) for specific 1-based PDF page numbers."""
    if _has_pkg("fitz"):
        import fitz  # type: ignore

        doc = fitz.open(path)
        out_pages = []
        rdir = Path(render_dir) if render_dir else None
        if rdir:
            rdir.mkdir(parents=True, exist_ok=True)
        for pg in pages:
            if pg < 1 or pg > len(doc):
                out_pages.append({"page": pg, "error": f"out of range 1..{len(doc)}"})
                continue
            page = doc[pg - 1]
            txt = page.get_text("text").strip()
            item: dict[str, Any] = {"page": pg, "chars": len(txt), "text": txt[:max_chars_per_page]}
            if rdir:
                pix = page.get_pixmap(dpi=dpi)
                img_path = rdir / f"{Path(path).stem}_p{pg}.png"
                pix.save(str(img_path))
                item["image"] = str(img_path)
            out_pages.append(item)
        total = len(doc)
        doc.close()
        return {"path": path, "backend": "pymupdf", "total_pages": total, "sliced": out_pages}

    if _has_pkg("pypdf") or _has_pkg("PyPDF2"):
        mod = __import__("pypdf" if _has_pkg("pypdf") else "PyPDF2")
        reader = mod.PdfReader(path)
        total = len(reader.pages)
        out_pages = []
        for pg in pages:
            if pg < 1 or pg > total:
                out_pages.append({"page": pg, "error": f"out of range 1..{total}"})
                continue
            txt = (reader.pages[pg - 1].extract_text() or "").strip()
            out_pages.append({"page": pg, "chars": len(txt), "text": txt[:max_chars_per_page]})
        res: dict[str, Any] = {"path": path, "backend": mod.__name__, "total_pages": total, "sliced": out_pages}
        if render_dir:
            res["note"] = "PNG page rendering requires PyMuPDF (`fitz`); text extracted only."
        return res

    pdftotext = shutil.which("pdftotext")
    if pdftotext:
        out_pages = []
        for pg in pages:
            t = subprocess.run([pdftotext, "-f", str(pg), "-l", str(pg), path, "-"], capture_output=True, text=True, errors="replace", timeout=20).stdout.strip()
            out_pages.append({"page": pg, "chars": len(t), "text": t[:max_chars_per_page]})
        return {"path": path, "backend": "poppler", "sliced": out_pages}

    return {
        "path": path,
        "error": "No PDF backend available. Install `pip install --user pymupdf` (or `pypdf`), or use `pdftotext`.",
    }


# Pure-stdlib XLSX helpers (Python 3.8+ zero-dependency fallback using zipfile + ElementTree)
_XLSX_NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main", "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}


def _col_to_idx(col: str) -> int:
    n = 0
    for ch in col.upper():
        n = n * 26 + (ord(ch) - ord("A") + 1)
    return n


def _parse_cell_ref(ref: str) -> tuple[int, int]:
    m = re.match(r"^([A-Za-z]+)(\d+)$", ref.strip())
    if not m:
        return (0, 0)
    return (int(m.group(2)), _col_to_idx(m.group(1)))


def _xlsx_stdlib_open(path: str) -> tuple[list[tuple[str, str]], list[str]]:
    with zipfile.ZipFile(path, "r") as zf:
        shared: list[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            sroot = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in sroot.findall("s:si", _XLSX_NS):
                shared.append("".join(t.text or "" for t in si.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t")))
        rels: dict[str, str] = {}
        if "xl/_rels/workbook.xml.rels" in zf.namelist():
            rroot = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
            for rel in rroot:
                rid = rel.attrib.get("Id")
                tgt = rel.attrib.get("Target", "")
                if rid:
                    tgt_clean = tgt.lstrip("/")
                    rels[rid] = tgt_clean if tgt_clean.startswith("xl/") else f"xl/{tgt_clean}"
        wroot = ET.fromstring(zf.read("xl/workbook.xml"))
        sheets: list[tuple[str, str]] = []
        for sh in wroot.findall(".//s:sheets/s:sheet", _XLSX_NS):
            name = sh.attrib.get("name", "")
            rid = sh.attrib.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id", "")
            target = rels.get(rid, "")
            if name and target in zf.namelist():
                sheets.append((name, target))
        return sheets, shared


def _xlsx_stdlib_read_sheet(
    path: str,
    target: str,
    shared: list[str],
    row_min: int = 1,
    row_max: int | None = None,
    col_min: int = 1,
    col_max: int = 20,
) -> tuple[list[list[Any]], int, int]:
    rows_out: list[list[Any]] = []
    max_r = 0
    max_c = 0
    with zipfile.ZipFile(path, "r") as zf:
        root = ET.fromstring(zf.read(target))
        for row_el in root.findall(".//s:sheetData/s:row", _XLSX_NS):
            r_num = int(row_el.attrib.get("r", "0") or 0)
            if r_num > max_r:
                max_r = r_num
            if r_num < row_min:
                continue
            if row_max is not None and r_num > row_max:
                continue
            row_map: dict[int, Any] = {}
            for c_el in row_el.findall("s:c", _XLSX_NS):
                _, c_num = _parse_cell_ref(c_el.attrib.get("r", ""))
                if c_num > max_c:
                    max_c = c_num
                if c_num < col_min or c_num > col_max:
                    continue
                ctype = c_el.attrib.get("t", "")
                val: Any = None
                if ctype == "inlineStr":
                    val = "".join(t.text or "" for t in c_el.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t"))
                else:
                    v_el = c_el.find("s:v", _XLSX_NS)
                    if v_el is not None and v_el.text is not None:
                        if ctype == "s":
                            idx = int(v_el.text)
                            val = shared[idx] if 0 <= idx < len(shared) else v_el.text
                        elif ctype == "b":
                            val = v_el.text == "1"
                        elif ctype in ("str", "e"):
                            val = v_el.text
                        else:
                            try:
                                f = float(v_el.text)
                                val = int(f) if f.is_integer() else f
                            except Exception:
                                val = v_el.text
                row_map[c_num] = val
            if row_map:
                hi = min(col_max, max(row_map.keys()))
                rows_out.append([row_map.get(ci) for ci in range(col_min, hi + 1)])
    return rows_out, max_r, max_c


def xlsx_overview(path: str, preview_rows: int = 3) -> dict[str, Any]:
    """List sheets, dimensions, and header/preview rows (openpyxl -> pure-stdlib fallback)."""
    if _has_pkg("openpyxl"):
        import openpyxl  # type: ignore

        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        sheets = []
        for name in wb.sheetnames:
            ws = wb[name]
            rows = []
            for idx, row in enumerate(ws.iter_rows(values_only=True)):
                if idx >= preview_rows:
                    break
                rows.append([v for v in row[:20]])
            sheets.append({
                "name": name,
                "max_row": ws.max_row,
                "max_col": ws.max_column,
                "preview_rows": rows,
            })
        wb.close()
        return {"path": path, "backend": "openpyxl", "sheets": sheets}

    sheet_targets, shared = _xlsx_stdlib_open(path)
    sheets = []
    for name, target in sheet_targets:
        rows, max_r, max_c = _xlsx_stdlib_read_sheet(path, target, shared, row_min=1, row_max=preview_rows, col_min=1, col_max=20)
        sheets.append({"name": name, "max_row": max_r, "max_col": max_c, "preview_rows": rows})
    return {"path": path, "backend": "stdlib", "sheets": sheets}


def xlsx_slice(
    path: str,
    sheet: str,
    cell_range: str | None = None,
    max_rows: int = 50,
    max_cols: int = 20,
) -> dict[str, Any]:
    """Read only a target cell range (e.g. 'A1:F25') or bounded top rows (openpyxl -> pure-stdlib fallback)."""
    if _has_pkg("openpyxl"):
        import openpyxl  # type: ignore

        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        if sheet not in wb.sheetnames:
            names = wb.sheetnames
            wb.close()
            return {"path": path, "error": f"sheet '{sheet}' not found; available: {names}"}
        ws = wb[sheet]
        rows = []
        if cell_range:
            for row in ws[cell_range]:
                rows.append([cell.value for cell in row])
                if len(rows) >= max_rows:
                    break
        else:
            for idx, row in enumerate(ws.iter_rows(values_only=True)):
                if idx >= max_rows:
                    break
                rows.append(list(row[:max_cols]))
        wb.close()
        return {"path": path, "backend": "openpyxl", "sheet": sheet, "range": cell_range or f"top {len(rows)} rows", "rows": rows}

    sheet_targets, shared = _xlsx_stdlib_open(path)
    tmap = dict(sheet_targets)
    if sheet not in tmap:
        return {"path": path, "error": f"sheet '{sheet}' not found; available: {list(tmap.keys())}"}
    r1, c1, r2, c2 = 1, 1, max_rows, max_cols
    if cell_range and ":" in cell_range:
        a, b = cell_range.split(":", 1)
        r1, c1 = _parse_cell_ref(a)
        r2, c2 = _parse_cell_ref(b)
        r2 = min(r2, r1 + max_rows - 1)
    rows, _, _ = _xlsx_stdlib_read_sheet(path, tmap[sheet], shared, row_min=r1, row_max=r2, col_min=c1, col_max=c2)
    return {"path": path, "backend": "stdlib", "sheet": sheet, "range": cell_range or f"top {len(rows)} rows", "rows": rows}


def doctor() -> dict[str, Any]:
    """Report Python version, optional backends, CLI tools, and feature readiness on this machine."""
    py_ver = ".".join(map(str, sys.version_info[:3]))
    has_fitz = _has_pkg("fitz")
    has_pypdf = _has_pkg("pypdf") or _has_pkg("PyPDF2")
    has_openpyxl = _has_pkg("openpyxl")
    has_bs4 = _has_pkg("bs4")
    has_lxml = _has_pkg("lxml")
    pdf_backend = "pymupdf" if has_fitz else ("pypdf" if has_pypdf else ("poppler" if shutil.which("pdftotext") else "none"))
    return {
        "python": py_ver,
        "python_38_plus_ok": sys.version_info >= (3, 8),
        "platform": sys.platform,
        "features": {
            "exec_batch_outline_slice_store": "ready (stdlib)",
            "rg_search": "ready (ripgrep)" if shutil.which("rg") else "ready (stdlib fallback)",
            "web_fetch_extract": "ready (bs4+lxml)" if (has_bs4 and has_lxml) else ("ready (bs4)" if has_bs4 else "ready (stdlib HTMLParser fallback)"),
            "xlsx_slicing": "ready (openpyxl)" if has_openpyxl else "ready (stdlib zipfile+xml fallback)",
            "pdf_slicing": f"ready ({pdf_backend})" if pdf_backend != "none" else "missing (install pymupdf/pypdf or poppler-utils)",
            "pdf_page_png_render": "ready (pymupdf)" if has_fitz else "unavailable (needs pymupdf)",
        },
        "cli_tools": {k: bool(shutil.which(k)) for k in ("rg", "git", "pdftotext", "pdfinfo", "node", "uv")},
        "optional_packages": {"fitz": has_fitz, "pypdf": has_pypdf, "openpyxl": has_openpyxl, "bs4": has_bs4, "lxml": has_lxml},
        "phase2_mcp_readiness": {
            "fastmcp_codemode": sys.version_info >= (3, 10),
            "mcporter_requires_node24": bool(shutil.which("node")),
        },
    }


# ── Inline Code Mode Executor (`cm.py exec`) ──────────────────────────────────

def exec_code(code: str, budget: int = DEFAULT_BUDGET, cwd: str | None = None) -> int:
    """Execute a Python snippet with all Code Mode helpers pre-injected and stdout hard-capped."""
    old_cwd = os.getcwd()
    if cwd:
        os.chdir(cwd)
    env: dict[str, Any] = {
        "__name__": "__codemode__",
        "Path": Path,
        "json": json,
        "re": re,
        "os": os,
        "batch": batch,
        "rg": rg,
        "outline": outline,
        "read_slice": read_slice,
        "fetch": fetch,
        "pdf_toc": pdf_toc,
        "pdf_slice": pdf_slice,
        "xlsx_overview": xlsx_overview,
        "xlsx_slice": xlsx_slice,
        "store": store,
        "load": load,
        "list_store": list_store,
        "emit": emit,
    }
    buf = io.StringIO()
    rc = 0
    try:
        with redirect_stdout(buf):
            exec(compile(code, "<code-mode>", "exec"), env, env)
    except Exception:
        rc = 1
        buf.write("\n" + traceback.format_exc())
    finally:
        if cwd:
            os.chdir(old_cwd)

    out = buf.getvalue()
    if budget > 0 and len(out) > budget:
        key = f"exec_overflow_{int(time.time() * 1000) % 1000000}"
        store(key, out)
        head = out[: max(200, budget - 220)].rstrip()
        sys.stdout.write(
            f"{head}\n\n"
            f"... [budget cap {budget:,} chars hit: showed {len(head):,}/{len(out):,} chars; "
            f"full output saved in store('{key}')]\n"
        )
    else:
        sys.stdout.write(out)
    return rc


# ── CLI Entrypoint ────────────────────────────────────────────────────────────

def _build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="cm.py", description="Code Mode runtime for batched, bounded tool execution.")
    ap.add_argument("--session", help="Scratchpad session id (default: $CM_SESSION or 'default')")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_exec = sub.add_parser("exec", help="Execute Python code with pre-injected Code Mode helpers")
    p_exec.add_argument("-c", "--code", help="Inline Python code (or pass '-' / stdin)")
    p_exec.add_argument("-f", "--file", help="Path to Python script file")
    p_exec.add_argument("--budget", type=int, default=DEFAULT_BUDGET, help="Max stdout chars (default 6000)")
    p_exec.add_argument("--cwd", help="Working directory")

    p_batch = sub.add_parser("batch", help="Run multiple shell commands in parallel")
    p_batch.add_argument("commands", nargs="+", help="Shell commands to run concurrently")
    p_batch.add_argument("--cwd", help="Working directory")
    p_batch.add_argument("--timeout", type=int, default=30)
    p_batch.add_argument("--max-chars", type=int, default=1200)

    p_out = sub.add_parser("outline", help="Compact structural outline of files/dirs/PDFs/XLSX")
    p_out.add_argument("paths", nargs="+")

    p_sl = sub.add_parser("slice", help="Read exact line range or regex hunks from a file")
    p_sl.add_argument("path")
    p_sl.add_argument("--start", type=int, default=1)
    p_sl.add_argument("--end", type=int)
    p_sl.add_argument("--pattern")
    p_sl.add_argument("--context", type=int, default=3)
    p_sl.add_argument("--max-lines", type=int, default=120)

    p_fe = sub.add_parser("fetch", help="Fetch 1+ URLs concurrently and extract clean/matching text")
    p_fe.add_argument("urls", nargs="+")
    p_fe.add_argument("-q", "--query", help="Filter sections matching query terms")
    p_fe.add_argument("--max-chars", type=int, default=2500)

    p_pdf = sub.add_parser("pdf", help="Inspect PDF TOC or slice specific pages")
    p_pdf.add_argument("path")
    p_pdf.add_argument("--pages", help="Comma-separated 1-based page numbers, e.g. 5,12")
    p_pdf.add_argument("--render-dir", help="Render sliced pages as PNGs into this dir")

    p_xl = sub.add_parser("xlsx", help="Inspect XLSX sheets or slice a cell range")
    p_xl.add_argument("path")
    p_xl.add_argument("--sheet")
    p_xl.add_argument("--range", dest="cell_range")

    p_st = sub.add_parser("store", help="List or load scratchpad entries")
    p_st.add_argument("--load", dest="load_key", help="Load a stored key")
    p_st.add_argument("--max-chars", type=int, default=4000)

    sub.add_parser("doctor", help="Check Python version, optional backends, and feature readiness")

    return ap


def main(argv: Sequence[str] | None = None) -> int:
    ap = _build_parser()
    a = ap.parse_args(argv)
    if a.session:
        os.environ["CM_SESSION"] = a.session

    if a.cmd == "exec":
        if a.file:
            code = Path(a.file).read_text(encoding="utf-8")
        elif a.code is not None and a.code != "-":
            code = a.code
        else:
            code = sys.stdin.read()
        return exec_code(code, budget=a.budget, cwd=a.cwd)

    if a.cmd == "batch":
        emit(batch(a.commands, cwd=a.cwd, timeout=a.timeout, max_chars=a.max_chars), max_chars=DEFAULT_BUDGET)
        return 0
    if a.cmd == "outline":
        emit(outline(a.paths), max_chars=DEFAULT_BUDGET)
        return 0
    if a.cmd == "slice":
        emit(read_slice(a.path, start=a.start, end=a.end, pattern=a.pattern, context=a.context, max_lines=a.max_lines), max_chars=DEFAULT_BUDGET)
        return 0
    if a.cmd == "fetch":
        emit(fetch(a.urls, query=a.query, max_chars=a.max_chars), max_chars=DEFAULT_BUDGET)
        return 0
    if a.cmd == "pdf":
        if a.pages:
            pgs = [int(x.strip()) for x in a.pages.split(",") if x.strip()]
            emit(pdf_slice(a.path, pgs, render_dir=a.render_dir), max_chars=DEFAULT_BUDGET)
        else:
            emit(pdf_toc(a.path), max_chars=DEFAULT_BUDGET)
        return 0
    if a.cmd == "xlsx":
        if a.sheet:
            emit(xlsx_slice(a.path, a.sheet, cell_range=a.cell_range), max_chars=DEFAULT_BUDGET)
        else:
            emit(xlsx_overview(a.path), max_chars=DEFAULT_BUDGET)
        return 0
    if a.cmd == "store":
        if a.load_key:
            emit(load(a.load_key), max_chars=a.max_chars)
        else:
            emit(list_store(), max_chars=a.max_chars)
        return 0
    if a.cmd == "doctor":
        emit(doctor(), max_chars=DEFAULT_BUDGET)
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
