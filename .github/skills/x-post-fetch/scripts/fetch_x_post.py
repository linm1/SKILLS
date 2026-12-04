#!/usr/bin/env python3
"""Zero-dependency CLI to retrieve and search public X (Twitter) posts as JSON.

Supports standard posts, long-form note_tweets (with verified mirror
enrichment), quote-tweet chains, parent thread walks, media/video/card
metadata, parallel t.co link expansion, keep-alive connection pooling,
bounded parallel batch hydration, local TTL caching, multi-channel discovery
(xpf_discover) and numeric-claim provenance (xpf_provenance), stdlib only.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime
import gzip
import html
import html.parser
import http.client
import json
import math
import os
import queue
import random
import re
import socket
import ssl
import sys
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import xpf_discover
import xpf_provenance

SNOWFLAKE_EPOCH_MS = 1288834974657
DEFAULT_USER_AGENT = "x-post-fetch/2.0 (Python stdlib)"
DEFAULT_WORKERS = 4
MAX_WORKERS = 8
DEFAULT_CACHE_TTL = 3600

HOST_CONCURRENCY_LIMITS: Dict[str, int] = {
    "cdn.syndication.twimg.com": 4,
    "publish.twitter.com": 4,
    "api.fxtwitter.com": 2,
    "api.vxtwitter.com": 2,
    "t.co": 4,
}
DEFAULT_HOST_LIMIT = 4

ALLOWED_HOSTS = {
    "x.com",
    "www.x.com",
    "mobile.x.com",
    "twitter.com",
    "www.twitter.com",
    "mobile.twitter.com",
    "m.twitter.com",
    "fxtwitter.com",
    "www.fxtwitter.com",
    "vxtwitter.com",
    "www.vxtwitter.com",
    "fixupx.com",
    "www.fixupx.com",
    "fixvx.com",
    "www.fixvx.com",
}

STATUS_PATH_RE = re.compile(
    r"^/(?:i/web/status|i/status|[A-Za-z0-9_]{1,15}/status(?:es)?)/(\d{5,20})(?:/.*)?$"
)
BARE_ID_RE = re.compile(r"^\d{5,20}$")
TCO_RE = re.compile(r"https?://t\.co/[A-Za-z0-9]+")


def _configure_utf8_io() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def _clone_dict(obj: Dict[str, Any]) -> Dict[str, Any]:
    return json.loads(json.dumps(obj))


def parse_status_id(raw_input: str) -> Tuple[Optional[str], Optional[str]]:
    """Extract numeric status ID from any X/Twitter status URL or bare ID.

    Returns (status_id, error_reason).
    """
    text = (raw_input or "").strip()
    if not text:
        return None, "Empty input; expected an X/Twitter status URL or numeric status ID."

    if BARE_ID_RE.match(text):
        return text, None

    candidate = text
    if not re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", candidate):
        candidate = "https://" + candidate

    try:
        parsed = urllib.parse.urlparse(candidate)
        host = (parsed.hostname or "").lower()
    except ValueError:
        return None, f"Malformed URL '{raw_input}'; expected an X/Twitter status URL."
    if host not in ALLOWED_HOSTS:
        return None, f"Unsupported host '{host or raw_input}'; expected an X/Twitter status URL."

    match = STATUS_PATH_RE.match(parsed.path or "")
    if not match:
        return None, f"URL path '{parsed.path}' does not contain a valid /status/<id> segment."

    return match.group(1), None


def decode_snowflake_utc(status_id: str) -> Optional[str]:
    """Decode Twitter Snowflake ID to an ISO-8601 UTC timestamp."""
    try:
        sid = int(status_id)
    except ValueError:
        return None
    if sid < (1 << 22):
        return None
    ts_ms = (sid >> 22) + SNOWFLAKE_EPOCH_MS
    dt = datetime.datetime.fromtimestamp(ts_ms / 1000.0, tz=datetime.timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def compute_syndication_token(status_id: str) -> str:
    """Exact platform.twitter.com/widgets.js syndication token formula.

    JS reference: ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\\.)/g, '')
    """
    val = (int(status_id) / 1e15) * math.pi
    chars = "0123456789abcdefghijklmnopqrstuvwxyz"

    int_part = int(val)
    frac_part = val - int_part

    if int_part == 0:
        int_str = "0"
    else:
        digits: List[str] = []
        n = int_part
        while n > 0:
            digits.append(chars[n % 36])
            n //= 36
        int_str = "".join(reversed(digits))

    frac_digits: List[str] = []
    f = frac_part
    for _ in range(12):
        f *= 36.0
        d = int(f)
        frac_digits.append(chars[d])
        f -= d
        if f == 0.0:
            break

    raw = f"{int_str}.{''.join(frac_digits)}"
    return re.sub(r"(0+|\.)", "", raw)


class _HostConnectionPool:
    """Thread-safe per-host HTTP/HTTPS keep-alive pool with rate-limit guards."""

    def __init__(self, max_per_host: int = MAX_WORKERS) -> None:
        self._max_per_host = max(1, max_per_host)
        self._lock = threading.Lock()
        self._pools: Dict[Tuple[str, str, int], queue.LifoQueue[http.client.HTTPConnection]] = {}
        self._semaphores: Dict[str, threading.Semaphore] = {}
        self._host_429_counts: Dict[str, int] = {}
        self._ssl_ctx = ssl.create_default_context()

    def _get_pool(self, key: Tuple[str, str, int]) -> queue.LifoQueue[http.client.HTTPConnection]:
        with self._lock:
            pool = self._pools.get(key)
            if pool is None:
                pool = queue.LifoQueue(maxsize=self._max_per_host)
                self._pools[key] = pool
            return pool

    def _get_semaphore(self, host: str) -> threading.Semaphore:
        with self._lock:
            sem = self._semaphores.get(host)
            if sem is None:
                limit = HOST_CONCURRENCY_LIMITS.get(host, DEFAULT_HOST_LIMIT)
                sem = threading.Semaphore(limit)
                self._semaphores[host] = sem
            return sem

    def _is_circuit_open(self, host: str) -> bool:
        with self._lock:
            return self._host_429_counts.get(host, 0) >= 2

    def _record_status(self, host: str, status: int) -> None:
        with self._lock:
            if status == 429:
                self._host_429_counts[host] = self._host_429_counts.get(host, 0) + 1
            elif 200 <= status < 400:
                self._host_429_counts[host] = 0

    def _make_conn(self, scheme: str, host: str, port: int, timeout: float) -> http.client.HTTPConnection:
        if scheme == "https":
            return http.client.HTTPSConnection(host, port, timeout=timeout, context=self._ssl_ctx)
        return http.client.HTTPConnection(host, port, timeout=timeout)

    def _acquire_conn(
        self, scheme: str, host: str, port: int, timeout: float
    ) -> Tuple[http.client.HTTPConnection, bool]:
        pool = self._get_pool((scheme, host, port))
        try:
            conn = pool.get_nowait()
            conn.timeout = timeout
            if conn.sock is not None:
                try:
                    conn.sock.settimeout(timeout)
                except OSError:
                    pass
            return conn, True
        except queue.Empty:
            return self._make_conn(scheme, host, port, timeout), False

    def _release_conn(
        self,
        scheme: str,
        host: str,
        port: int,
        conn: http.client.HTTPConnection,
        reusable: bool,
    ) -> None:
        if not reusable:
            try:
                conn.close()
            except Exception:
                pass
            return
        pool = self._get_pool((scheme, host, port))
        try:
            pool.put_nowait(conn)
        except queue.Full:
            try:
                conn.close()
            except Exception:
                pass

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Optional[Dict[str, str]] = None,
        timeout: float = 10.0,
        max_bytes: Optional[int] = None,
    ) -> Tuple[Optional[int], Dict[str, str], Optional[bytes], Optional[Dict[str, Any]]]:
        parsed = urllib.parse.urlsplit(url)
        scheme = (parsed.scheme or "https").lower()
        host = (parsed.hostname or "").lower()
        if not host:
            return None, {}, None, {"error_code": "network_error", "reason": f"Invalid URL: {url}"}
        port = parsed.port or (443 if scheme == "https" else 80)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        if self._is_circuit_open(host):
            return 429, {}, None, {
                "error_code": "rate_limited",
                "http_status": 429,
                "reason": f"Host '{host}' temporarily skipped after consecutive HTTP 429 responses.",
            }

        req_headers = {"Connection": "keep-alive"}
        if method.upper() == "GET":
            req_headers["Accept-Encoding"] = "gzip"
        if headers:
            req_headers.update(headers)

        sem = self._get_semaphore(host)
        with sem:
            attempt = 0
            while attempt < 2:
                attempt += 1
                conn, from_pool = self._acquire_conn(scheme, host, port, timeout)
                try:
                    conn.request(method.upper(), path, headers=req_headers)
                    resp = conn.getresponse()
                    status = resp.status
                    reason = resp.reason
                    resp_headers = {k.lower(): v for k, v in resp.getheaders()}
                    if method.upper() == "HEAD":
                        raw_body = b""
                        resp.read()
                    elif max_bytes is not None:
                        raw_body = resp.read(max_bytes)
                    else:
                        raw_body = resp.read()
                    reusable = (
                        not resp.will_close
                        and resp_headers.get("connection", "").lower() != "close"
                        and max_bytes is None
                    )
                    self._release_conn(scheme, host, port, conn, reusable)
                    self._record_status(host, status)

                    if raw_body and resp_headers.get("content-encoding", "").lower() == "gzip":
                        try:
                            raw_body = gzip.decompress(raw_body)
                        except Exception:
                            pass

                    if status == 429:
                        return status, resp_headers, raw_body, {
                            "error_code": "rate_limited",
                            "http_status": status,
                            "reason": f"HTTP {status}: {reason}",
                        }
                    if status >= 400:
                        if status == 404:
                            err_code = "not_found"
                        elif status in (401, 403):
                            err_code = "auth_required"
                        else:
                            err_code = "http_error"
                        return status, resp_headers, raw_body, {
                            "error_code": err_code,
                            "http_status": status,
                            "reason": f"HTTP {status}: {reason}",
                        }
                    return status, resp_headers, raw_body, None
                except (
                    http.client.RemoteDisconnected,
                    http.client.BadStatusLine,
                    http.client.CannotSendRequest,
                    ConnectionResetError,
                    BrokenPipeError,
                ) as exc:
                    self._release_conn(scheme, host, port, conn, False)
                    if from_pool and attempt == 1:
                        continue
                    return None, {}, None, {"error_code": "network_error", "reason": str(exc)}
                except ssl.SSLError as exc:
                    self._release_conn(scheme, host, port, conn, False)
                    return None, {}, None, {"error_code": "ssl_error", "reason": f"SSL error: {exc}"}
                except (TimeoutError, socket.timeout):
                    self._release_conn(scheme, host, port, conn, False)
                    return None, {}, None, {
                        "error_code": "timeout",
                        "reason": f"Request timed out after {timeout}s.",
                    }
                except OSError as exc:
                    self._release_conn(scheme, host, port, conn, False)
                    msg = str(exc)
                    if "SSL" in msg.upper():
                        return None, {}, None, {"error_code": "ssl_error", "reason": msg}
                    return None, {}, None, {"error_code": "network_error", "reason": msg}
                except Exception as exc:
                    self._release_conn(scheme, host, port, conn, False)
                    return None, {}, None, {"error_code": "network_error", "reason": str(exc)}

        return None, {}, None, {"error_code": "network_error", "reason": "Connection failed after retry."}

    def close_all(self) -> None:
        with self._lock:
            pools = list(self._pools.values())
            self._pools.clear()
        for pool in pools:
            while True:
                try:
                    conn = pool.get_nowait()
                    try:
                        conn.close()
                    except Exception:
                        pass
                except queue.Empty:
                    break


_DEFAULT_POOL = _HostConnectionPool()


class _InFlightCache:
    """Deduplicates concurrent requests for the same status ID within a batch."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._completed: Dict[str, Dict[str, Any]] = {}
        self._events: Dict[str, threading.Event] = {}

    def get_or_run(self, key: str, fn: Callable[[], Dict[str, Any]]) -> Dict[str, Any]:
        with self._lock:
            if key in self._completed:
                return _clone_dict(self._completed[key])
            ev = self._events.get(key)
            if ev is None:
                ev = threading.Event()
                self._events[key] = ev
                is_leader = True
            else:
                is_leader = False

        if not is_leader:
            ev.wait()
            with self._lock:
                if key in self._completed:
                    return _clone_dict(self._completed[key])
            return fn()

        try:
            result = fn()
        except Exception:
            with self._lock:
                self._events.pop(key, None)
            ev.set()
            raise

        with self._lock:
            if result.get("ok") or result.get("error_code") in ("not_found", "auth_required", "invalid_url"):
                self._completed[key] = _clone_dict(result)
            self._events.pop(key, None)
        ev.set()
        return result


def default_cache_dir() -> Path:
    """Return a portable OS-appropriate cache directory (Windows 10 + Linux)."""
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or tempfile.gettempdir()
        return Path(base) / "x-post-fetch" / "cache"
    xdg = os.environ.get("XDG_CACHE_HOME")
    if xdg:
        return Path(xdg) / "x-post-fetch"
    return Path.home() / ".cache" / "x-post-fetch"


class _DiskCache:
    """Atomic, TTL-bounded JSON cache keyed by (status_id, mirrors, resolve_tco)."""

    def __init__(self, cache_dir: Optional[Path] = None, ttl: int = DEFAULT_CACHE_TTL) -> None:
        self.cache_dir = Path(cache_dir) if cache_dir is not None else default_cache_dir()
        self.ttl = max(0, int(ttl))

    def _path(self, status_id: str, enable_mirrors: bool, resolve_tco: bool) -> Path:
        safe_id = re.sub(r"[^0-9]", "", status_id)
        return self.cache_dir / f"{safe_id}_m{int(enable_mirrors)}_t{int(resolve_tco)}.json"

    def get(self, status_id: str, enable_mirrors: bool, resolve_tco: bool) -> Optional[Dict[str, Any]]:
        if self.ttl <= 0:
            return None
        path = self._path(status_id, enable_mirrors, resolve_tco)
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return None
        if not isinstance(raw, dict):
            return None
        saved_at = raw.get("cached_epoch")
        payload = raw.get("result")
        if not isinstance(saved_at, (int, float)) or not isinstance(payload, dict):
            return None
        cached_post = payload.get("post")
        if isinstance(cached_post, dict) and str(cached_post.get("status_id") or "") != status_id:
            return None
        age = time.time() - float(saved_at)
        if age < 0 or age > self.ttl:
            return None
        out = _clone_dict(payload)
        out["cached"] = True
        out["cached_at"] = raw.get("cached_at")
        out["cache_age_s"] = int(age)
        return out

    def set(self, status_id: str, enable_mirrors: bool, resolve_tco: bool, result: Dict[str, Any]) -> None:
        if self.ttl <= 0 or not result.get("ok"):
            return
        path = self._path(status_id, enable_mirrors, resolve_tco)
        now = time.time()
        envelope = {
            "cached_epoch": now,
            "cached_at": datetime.datetime.fromtimestamp(now, tz=datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "result": result,
        }
        tmp_path: Optional[Path] = None
        try:
            self.cache_dir.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=str(self.cache_dir),
                prefix=f".{status_id}_",
                suffix=".tmp",
                delete=False,
            ) as fh:
                tmp_path = Path(fh.name)
                json.dump(envelope, fh, ensure_ascii=False)
            os.replace(str(tmp_path), str(path))
        except Exception:
            if tmp_path is not None:
                try:
                    tmp_path.unlink(missing_ok=True)
                except Exception:
                    pass


def _http_get_json(
    url: str,
    timeout: float = 10.0,
    user_agent: str = DEFAULT_USER_AGENT,
    pool: Optional[_HostConnectionPool] = None,
) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
    """Fetch JSON over HTTP using keep-alive pooling. Returns (data, error_dict)."""
    active_pool = pool or _DEFAULT_POOL
    headers = {
        "User-Agent": user_agent,
        "Accept": "application/json, text/plain, */*",
    }
    status, resp_headers, raw_body, err = active_pool.request("GET", url, headers=headers, timeout=timeout)
    if err is not None and err.get("error_code") == "rate_limited":
        retry_after = resp_headers.get("retry-after")
        if retry_after and retry_after.isdigit():
            delay = min(float(retry_after), min(timeout, 3.0))
            if delay > 0:
                time.sleep(delay + random.uniform(0.05, 0.25))
                status, resp_headers, raw_body, err = active_pool.request(
                    "GET", url, headers=headers, timeout=timeout
                )
    if err is not None:
        return None, err

    body = (raw_body or b"").decode("utf-8", errors="replace")
    if not body.strip():
        return None, {
            "error_code": "empty_response",
            "http_status": status,
            "reason": "Endpoint returned an empty body.",
        }
    try:
        data = json.loads(body)
    except json.JSONDecodeError as exc:
        return None, {
            "error_code": "invalid_json",
            "http_status": status,
            "reason": f"Endpoint returned non-JSON payload: {exc}",
        }
    if not isinstance(data, dict):
        return None, {
            "error_code": "invalid_json",
            "http_status": status,
            "reason": "Endpoint returned unexpected JSON type.",
        }
    return data, None


def resolve_tco_url(
    short_url: str,
    timeout: float = 6.0,
    user_agent: str = DEFAULT_USER_AGENT,
    pool: Optional[_HostConnectionPool] = None,
) -> str:
    """Resolve a t.co short link to its destination URL without downloading the body."""
    active_pool = pool or _DEFAULT_POOL
    status, resp_headers, _, err = active_pool.request(
        "HEAD",
        short_url,
        headers={"User-Agent": user_agent},
        timeout=timeout,
    )
    if err is not None or status is None:
        return short_url
    loc = resp_headers.get("location")
    if loc and loc.startswith("http"):
        return loc
    return short_url


def _resolve_tco_batch(
    short_urls: List[str],
    tco_resolver: Callable[[str], str],
    max_workers: int = 4,
) -> Dict[str, str]:
    unique = list(dict.fromkeys(short_urls))
    if not unique:
        return {}
    if len(unique) == 1:
        u = unique[0]
        return {u: tco_resolver(u)}
    out: Dict[str, str] = {}
    workers = max(1, min(max_workers, len(unique)))
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        fut_map = {ex.submit(tco_resolver, u): u for u in unique}
        for fut in concurrent.futures.as_completed(fut_map):
            u = fut_map[fut]
            try:
                out[u] = fut.result()
            except Exception:
                out[u] = u
    return out


def _classify_tombstone(data: Dict[str, Any]) -> Tuple[str, str]:
    tomb = data.get("tombstone") or {}
    text = ""
    if isinstance(tomb, dict):
        text_obj = tomb.get("text")
        if isinstance(text_obj, dict):
            text = str(text_obj.get("text") or "")
        elif isinstance(text_obj, str):
            text = text_obj
    lower = text.lower()
    if any(k in lower for k in ("protected", "age-restricted", "view this post", "log in", "suspended")):
        return "auth_required", text or "Post requires authentication or account is protected/suspended."
    return "not_found", text or "Post was deleted or is unavailable."


def _parse_created_at_iso(raw_created_at: Optional[str], status_id: str) -> Optional[str]:
    if raw_created_at:
        m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$", raw_created_at)
        if m:
            return m.group(1) + "Z"
        try:
            dt = datetime.datetime.strptime(raw_created_at, "%a %b %d %H:%M:%S %z %Y")
            return dt.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except ValueError:
            pass
    return decode_snowflake_utc(status_id)


def _extract_media(raw: Dict[str, Any]) -> List[Dict[str, Any]]:
    media_out: List[Dict[str, Any]] = []
    details = raw.get("mediaDetails") or []
    for item in details:
        if not isinstance(item, dict):
            continue
        mtype = item.get("type", "unknown")
        entry: Dict[str, Any] = {
            "type": mtype,
            "media_url": item.get("media_url_https") or item.get("media_url"),
            "expanded_url": item.get("expanded_url"),
            "short_url": item.get("url"),
        }
        if item.get("ext_alt_text"):
            entry["alt_text"] = item["ext_alt_text"]
        vinfo = item.get("video_info")
        if isinstance(vinfo, dict):
            entry["duration_ms"] = vinfo.get("duration_millis")
            variants = [
                v for v in (vinfo.get("variants") or [])
                if isinstance(v, dict) and v.get("content_type") == "video/mp4" and v.get("url")
            ]
            if variants:
                best = max(variants, key=lambda v: int(v.get("bitrate") or 0))
                entry["video_url"] = best["url"]
        media_out.append(entry)
    return media_out


def _extract_card(raw: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    card = raw.get("card")
    if not isinstance(card, dict):
        return None
    bvals = card.get("binding_values") or {}
    if not isinstance(bvals, dict):
        return None

    def _get_str(key: str) -> Optional[str]:
        v = bvals.get(key)
        if isinstance(v, dict):
            return v.get("string_value")
        return None

    out: Dict[str, Any] = {}
    if card.get("name"):
        out["card_type"] = card["name"]
    for field, key in [
        ("title", "title"),
        ("description", "description"),
        ("domain", "domain"),
        ("url", "card_url"),
        ("vanity_url", "vanity_url"),
    ]:
        val = _get_str(key)
        if val:
            out[field] = val
    return out or None


def _normalize_syndication_tweet(
    raw: Dict[str, Any],
    *,
    resolve_tco: bool = True,
    tco_resolver: Callable[[str], str] = resolve_tco_url,
    depth: int = 2,
) -> Dict[str, Any]:
    status_id = str(raw.get("id_str") or raw.get("id") or "")
    user = raw.get("user") or {}
    entities = raw.get("entities") or {}

    note_tweet = raw.get("note_tweet")
    full_text = raw.get("text") or ""
    is_long_form = False
    is_truncated = False
    note_tweet_id = None

    if isinstance(note_tweet, dict):
        is_long_form = True
        note_tweet_id = note_tweet.get("id")
        nt_text = note_tweet.get("text") or ""
        if len(nt_text) > len(full_text):
            full_text = nt_text
        else:
            is_truncated = True

    full_text = html.unescape(full_text)

    url_map: Dict[str, str] = {}
    urls_out: List[Dict[str, str]] = []
    seen_expanded: set[str] = set()

    for u in (entities.get("urls") or []):
        if not isinstance(u, dict):
            continue
        short_u = u.get("url") or ""
        exp_u = u.get("expanded_url") or short_u
        disp_u = u.get("display_url") or exp_u
        if short_u and exp_u:
            url_map[short_u] = exp_u
        if exp_u and exp_u not in seen_expanded:
            seen_expanded.add(exp_u)
            urls_out.append({
                "short_url": short_u,
                "expanded_url": exp_u,
                "display_url": disp_u,
            })

    media_out = _extract_media(raw)
    media_short_urls = {m["short_url"] for m in media_out if m.get("short_url")}

    for short_u, exp_u in url_map.items():
        full_text = full_text.replace(short_u, exp_u)
    for m_short in media_short_urls:
        full_text = full_text.replace(m_short, "").strip()

    card = _extract_card(raw)
    residual_tco = list(TCO_RE.findall(full_text))
    if card and card.get("url") and TCO_RE.match(card["url"]) and card["url"] not in url_map:
        residual_tco.append(card["url"])

    if resolve_tco and residual_tco:
        resolved_map = _resolve_tco_batch(residual_tco, tco_resolver)
        for short_u, resolved in resolved_map.items():
            if resolved != short_u:
                if short_u in full_text:
                    full_text = full_text.replace(short_u, resolved)
                if resolved not in seen_expanded:
                    seen_expanded.add(resolved)
                    urls_out.append({
                        "short_url": short_u,
                        "expanded_url": resolved,
                        "display_url": resolved,
                    })
        if card and card.get("url") in resolved_map:
            card["url"] = resolved_map[card["url"]]
    elif card and card.get("url") in url_map:
        card["url"] = url_map[card["url"]]

    all_urls = [u["expanded_url"] for u in urls_out]
    if card and card.get("url"):
        all_urls.append(card["url"])
    is_x_article = any(
        re.search(r"https?://(?:www\.)?(?:x|twitter)\.com/(?:i/article|[^/]+/article)/", u)
        for u in all_urls
    ) or bool(raw.get("article"))

    quoted_out = None
    if depth > 0 and isinstance(raw.get("quoted_tweet"), dict):
        quoted_out = _normalize_syndication_tweet(
            raw["quoted_tweet"],
            resolve_tco=resolve_tco,
            tco_resolver=tco_resolver,
            depth=depth - 1,
        )

    snowflake_utc = decode_snowflake_utc(status_id)
    created_at = _parse_created_at_iso(raw.get("created_at"), status_id)

    screen_name = user.get("screen_name") or ""
    canonical_url = (
        f"https://x.com/{screen_name}/status/{status_id}"
        if screen_name
        else f"https://x.com/i/status/{status_id}"
    )

    out: Dict[str, Any] = {
        "status_id": status_id,
        "url": canonical_url,
        "author_name": user.get("name"),
        "author_handle": screen_name,
        "created_at": created_at,
        "snowflake_utc": snowflake_utc,
        "lang": raw.get("lang"),
        "text": full_text,
        "text_source": "syndication",
        "is_long_form": is_long_form,
        "is_truncated": is_truncated,
        "is_x_article": is_x_article,
        "urls": urls_out,
        "media": media_out,
        "card": card,
        "quoted_tweet": quoted_out,
        "in_reply_to_status_id": raw.get("in_reply_to_status_id_str"),
        "in_reply_to_handle": raw.get("in_reply_to_screen_name"),
        "metrics": {
            "likes": raw.get("favorite_count"),
            "replies": raw.get("conversation_count"),
        },
    }
    if note_tweet_id:
        out["note_tweet_id"] = note_tweet_id
    return out


class _AnchorHrefParser(html.parser.HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.hrefs: List[str] = []

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        if tag.lower() == "a":
            for name, value in attrs:
                if name.lower() == "href" and value:
                    self.hrefs.append(value)


def _oembed_mismatched_id(data: Dict[str, Any], status_id: str) -> Optional[str]:
    """Return an explicit status ID from oEmbed `url` or footer link if it disagrees with `status_id`."""
    raw_url = data.get("url")
    if isinstance(raw_url, str) and raw_url.strip():
        got, _ = parse_status_id(raw_url)
        if got and got != status_id:
            return got
    raw_html = data.get("html") or ""
    if isinstance(raw_html, str) and raw_html:
        p_close = re.search(r"</p>", raw_html, flags=re.IGNORECASE)
        footer = raw_html[p_close.end():] if p_close else raw_html
        parser = _AnchorHrefParser()
        try:
            parser.feed(footer)
            parser.close()
        except Exception:
            pass
        for href in parser.hrefs:
            got, _ = parse_status_id(href)
            if got and got != status_id:
                return got
    return None


def _parse_oembed_payload(
    data: Dict[str, Any],
    status_id: str,
    *,
    resolve_tco: bool = True,
    tco_resolver: Callable[[str], str] = resolve_tco_url,
) -> Dict[str, Any]:
    raw_html = data.get("html") or ""
    p_match = re.search(r"<p[^>]*>(.*?)</p>", raw_html, flags=re.DOTALL | re.IGNORECASE)
    inner = p_match.group(1) if p_match else raw_html

    anchors = re.findall(r'<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', inner, flags=re.DOTALL)
    tco_candidates: List[str] = []
    parsed_anchors: List[Tuple[str, str]] = []
    for href, label in anchors:
        href_clean = html.unescape(href)
        label_clean = html.unescape(re.sub(r"<[^>]+>", "", label)).strip()
        if "pic.twitter.com" in label_clean or "pic.x.com" in label_clean:
            continue
        parsed_anchors.append((href_clean, label_clean))
        if resolve_tco and TCO_RE.match(href_clean):
            tco_candidates.append(href_clean)

    resolved_map = _resolve_tco_batch(tco_candidates, tco_resolver) if (resolve_tco and tco_candidates) else {}

    urls_out: List[Dict[str, str]] = []
    seen: set[str] = set()
    for href_clean, label_clean in parsed_anchors:
        expanded = resolved_map.get(href_clean, href_clean)
        if expanded not in seen:
            seen.add(expanded)
            urls_out.append({
                "short_url": href_clean,
                "expanded_url": expanded,
                "display_url": label_clean or expanded,
            })

    text = re.sub(r"<br\s*/?>", "\n", inner, flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", "", text)
    text = html.unescape(text).strip()
    text = re.sub(r"\s*pic\.(?:twitter|x)\.com/[A-Za-z0-9]+\s*$", "", text).strip()
    for u in urls_out:
        if u["short_url"] in text:
            text = text.replace(u["short_url"], u["expanded_url"])
        if u["display_url"] in text and u["expanded_url"].startswith("http"):
            text = text.replace(u["display_url"], u["expanded_url"])

    if resolve_tco:
        extra = [u for u in TCO_RE.findall(text) if u not in resolved_map]
        if extra:
            extra_map = _resolve_tco_batch(extra, tco_resolver)
            for short_u, resolved in extra_map.items():
                if resolved != short_u:
                    text = text.replace(short_u, resolved)

    author_url = data.get("author_url") or ""
    handle_match = re.search(r"(?:x|twitter)\.com/([A-Za-z0-9_]+)", author_url)
    handle = handle_match.group(1) if handle_match else ""
    snowflake_utc = decode_snowflake_utc(status_id)

    return {
        "status_id": status_id,
        "url": data.get("url") or f"https://x.com/i/status/{status_id}",
        "author_name": data.get("author_name"),
        "author_handle": handle,
        "created_at": snowflake_utc,
        "snowflake_utc": snowflake_utc,
        "lang": None,
        "text": text,
        "text_source": "oembed",
        "is_long_form": False,
        "is_truncated": text.endswith("\u2026"),
        "is_x_article": False,
        "urls": urls_out,
        "media": [],
        "card": None,
        "quoted_tweet": None,
        "in_reply_to_status_id": None,
        "in_reply_to_handle": None,
        "metrics": {},
    }


def _normalize_fxtwitter_tweet(
    tweet: Dict[str, Any],
    status_id: str,
    *,
    resolve_tco: bool = True,
    tco_resolver: Callable[[str], str] = resolve_tco_url,
    depth: int = 2,
) -> Dict[str, Any]:
    tid = str(tweet.get("id") or status_id)
    author = tweet.get("author") or {}
    snowflake_utc = decode_snowflake_utc(tid)
    created_at = _parse_created_at_iso(tweet.get("created_at"), tid)
    text = html.unescape(tweet.get("text") or "")

    if resolve_tco:
        tco_links = TCO_RE.findall(text)
        if tco_links:
            for short_u, resolved in _resolve_tco_batch(tco_links, tco_resolver).items():
                if resolved != short_u:
                    text = text.replace(short_u, resolved)

    media_out: List[Dict[str, Any]] = []
    media_obj = tweet.get("media") or {}
    if isinstance(media_obj, dict):
        for photo in (media_obj.get("photos") or []):
            if isinstance(photo, dict):
                media_out.append({
                    "type": "photo",
                    "media_url": photo.get("url"),
                    "alt_text": photo.get("altText"),
                })
        for video in (media_obj.get("videos") or []):
            if isinstance(video, dict):
                media_out.append({
                    "type": "video",
                    "media_url": video.get("thumbnail_url"),
                    "video_url": video.get("url"),
                    "duration_ms": int(video["duration"] * 1000) if video.get("duration") else None,
                })

    quoted_out = None
    if depth > 0 and isinstance(tweet.get("quote"), dict) and _is_status_id(tweet["quote"].get("id")):
        q_raw = tweet["quote"]
        quoted_out = _normalize_fxtwitter_tweet(
            q_raw,
            str(q_raw.get("id") or ""),
            resolve_tco=resolve_tco,
            tco_resolver=tco_resolver,
            depth=depth - 1,
        )

    return {
        "status_id": tid,
        "url": tweet.get("url") or f"https://x.com/i/status/{tid}",
        "author_name": author.get("name"),
        "author_handle": author.get("screen_name") or "",
        "created_at": created_at,
        "snowflake_utc": snowflake_utc,
        "lang": tweet.get("lang"),
        "text": text,
        "text_source": "fxtwitter",
        "is_long_form": len(text) > 280,
        "is_truncated": False,
        "is_x_article": bool(tweet.get("article")),
        "urls": [],
        "media": media_out,
        "card": None,
        "quoted_tweet": quoted_out,
        "in_reply_to_status_id": tweet.get("replying_to_status"),
        "in_reply_to_handle": tweet.get("replying_to"),
        "metrics": {
            "likes": tweet.get("likes"),
            "replies": tweet.get("replies"),
        },
    }


def _normalize_vxtwitter_payload(
    data: Dict[str, Any],
    status_id: str,
    *,
    resolve_tco: bool = True,
    tco_resolver: Callable[[str], str] = resolve_tco_url,
) -> Optional[Dict[str, Any]]:
    if not data.get("tweetID") and data.get("text") is None:
        return None
    tid = str(data.get("tweetID") or status_id)
    snowflake_utc = decode_snowflake_utc(tid)
    created_at = _parse_created_at_iso(data.get("date"), tid)
    text = html.unescape(data.get("text") or "")

    if resolve_tco:
        tco_links = TCO_RE.findall(text)
        if tco_links:
            for short_u, resolved in _resolve_tco_batch(tco_links, tco_resolver).items():
                if resolved != short_u:
                    text = text.replace(short_u, resolved)

    media_out: List[Dict[str, Any]] = []
    for item in (data.get("media_extended") or []):
        if isinstance(item, dict):
            entry: Dict[str, Any] = {
                "type": item.get("type", "unknown"),
                "media_url": item.get("thumbnail_url") or item.get("url"),
            }
            if item.get("type") == "video":
                entry["video_url"] = item.get("url")
                if item.get("duration_millis"):
                    entry["duration_ms"] = item["duration_millis"]
            media_out.append(entry)

    quoted_out = None
    if isinstance(data.get("qrt"), dict) and _is_status_id(data["qrt"].get("tweetID")):
        quoted_out = _normalize_vxtwitter_payload(
            data["qrt"],
            str(data["qrt"].get("tweetID") or ""),
            resolve_tco=resolve_tco,
            tco_resolver=tco_resolver,
        )

    return {
        "status_id": tid,
        "url": data.get("tweetURL") or f"https://x.com/i/status/{tid}",
        "author_name": data.get("user_name"),
        "author_handle": data.get("user_screen_name") or "",
        "created_at": created_at,
        "snowflake_utc": snowflake_utc,
        "lang": data.get("lang"),
        "text": text,
        "text_source": "vxtwitter",
        "is_long_form": len(text) > 280,
        "is_truncated": False,
        "is_x_article": bool(data.get("article")),
        "urls": [],
        "media": media_out,
        "card": None,
        "quoted_tweet": quoted_out,
        "in_reply_to_status_id": data.get("replyingToID"),
        "in_reply_to_handle": data.get("replyingTo"),
        "metrics": {
            "likes": data.get("likes"),
            "replies": data.get("replies"),
        },
    }


def _is_status_id(value: Any) -> bool:
    return bool(BARE_ID_RE.match(str(value or "")))


def _mirror_tweet(name: str, data: Dict[str, Any]) -> Tuple[Optional[Dict[str, Any]], str]:
    """Return (tweet object, id it claims) from an fxtwitter or vxtwitter payload."""
    if name.startswith("fxtwitter"):
        tweet = data.get("tweet")
        if not isinstance(tweet, dict):
            return None, ""
        return tweet, str(tweet.get("id") or "")
    if not data.get("tweetID") and data.get("text") is None:
        return None, ""
    return data, str(data.get("tweetID") or "")


def _id_mismatch(expected: str, got: str) -> Dict[str, str]:
    return {
        "error_code": "id_mismatch",
        "reason": f"Mirror returned post id '{got or 'missing'}', expected '{expected}'.",
    }


def _expand_known_links(text: str, post: Dict[str, Any]) -> str:
    """Apply the official post's own t.co expansions and media-link removal to mirror text."""
    for u in post["urls"]:
        if u["short_url"]:
            text = text.replace(u["short_url"], u["expanded_url"])
    for m in post["media"]:
        if m.get("short_url"):
            text = text.replace(m["short_url"], "")
    return text.strip()


def _comparable_text(text: str, status_id: str) -> str:
    """Drop only whitespace differences and trailing truncation artifacts before comparing."""
    text = " ".join(text.split())
    artifact = re.compile(
        r"(?:\u2026|\.\.\.|"
        r"https?://(?:www\.)?(?:x|twitter)\.com/(?:i/web|[A-Za-z0-9_]{1,15})/status/"
        + re.escape(status_id)
        + r"(?:/(?:photo|video)/\d+)?)$"
    )
    while True:
        stripped = artifact.sub("", text).rstrip()
        if stripped == text:
            return text
        text = stripped


def _enrich_long_form_text(
    post: Dict[str, Any],
    *,
    timeout: float,
    user_agent: str,
    resolve_tco: bool,
    http_get_json: Callable[..., Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]],
    tco_resolver: Callable[[str], str],
    tried_backends: List[Dict[str, Any]],
) -> None:
    """Replace truncated syndication text only with a verified longer body from a mirror."""
    sid = post["status_id"]
    official = _comparable_text(post["text"], sid)
    refusals: List[str] = []

    for name, url in [
        ("fxtwitter_enrich", f"https://api.fxtwitter.com/status/{sid}"),
        ("vxtwitter_enrich", f"https://api.vxtwitter.com/Twitter/status/{sid}"),
    ]:
        data, err = http_get_json(url, timeout=timeout, user_agent=user_agent)
        failure: Optional[Dict[str, Any]] = None
        candidate = ""
        if data is None:
            failure = err or {"error_code": "network_error", "reason": "Enrichment failed."}
        else:
            tweet, got_id = _mirror_tweet(name, data)
            if tweet is None:
                failure = {"error_code": "not_found", "reason": "Mirror returned no tweet object."}
            elif got_id != sid:
                failure = _id_mismatch(sid, got_id)
            else:
                raw_text = tweet.get("text")
                candidate = html.unescape(raw_text) if isinstance(raw_text, str) else ""
                candidate = _expand_known_links(candidate, post)
                comparable = _comparable_text(candidate, sid)
                if not official or not comparable.startswith(official):
                    failure = {
                        "error_code": "text_mismatch",
                        "reason": "Mirror text does not agree with the official visible text.",
                    }
                elif len(comparable) <= len(official):
                    failure = {
                        "error_code": "no_longer_text",
                        "reason": "Enrichment backend did not return longer text.",
                    }
        if failure is not None:
            tried_backends.append({"backend": name, "ok": False, **failure})
            refusals.append(f"{name}: {failure.get('error_code')}")
            continue

        if resolve_tco:
            tco_links = TCO_RE.findall(candidate)
            if tco_links:
                for short_u, resolved in _resolve_tco_batch(tco_links, tco_resolver).items():
                    if resolved != short_u:
                        candidate = candidate.replace(short_u, resolved)
        post["text"] = candidate
        post["text_source"] = name
        post["is_truncated"] = False
        post["is_long_form"] = True
        tried_backends.append({"backend": name, "ok": True})
        return

    post["truncation_reason"] = "; ".join(refusals)


def fetch_single_post(
    status_id: str,
    *,
    timeout: float = 10.0,
    user_agent: str = DEFAULT_USER_AGENT,
    resolve_tco: bool = True,
    depth: int = 2,
    http_get_json: Callable[..., Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]] = _http_get_json,
    tco_resolver: Callable[[str], str] = resolve_tco_url,
    enable_mirrors: bool = True,
    disk_cache: Optional[_DiskCache] = None,
    inflight: Optional[_InFlightCache] = None,
) -> Dict[str, Any]:
    """Fetch one post across the fallback ladder. Always returns a structured dict."""
    if disk_cache is not None:
        cached = disk_cache.get(status_id, enable_mirrors, resolve_tco)
        if cached is not None:
            return cached

    def _run() -> Dict[str, Any]:
        tried_backends: List[Dict[str, Any]] = []
        tombstone_hint: Optional[Tuple[str, str]] = None

        # Backend 1: Twitter syndication endpoint
        token = compute_syndication_token(status_id)
        synd_url = f"https://cdn.syndication.twimg.com/tweet-result?id={status_id}&lang=en&token={token}"
        synd_data, synd_err = http_get_json(synd_url, timeout=timeout, user_agent=user_agent)
        got_id = str((synd_data or {}).get("id_str") or status_id)
        if got_id != status_id:
            synd_data, synd_err = None, {
                "error_code": "id_mismatch",
                "reason": f"Syndication returned post id '{got_id}', expected '{status_id}'.",
            }
        if synd_data is not None:
            typename = synd_data.get("__typename")
            if typename == "TweetTombstone":
                err_code, reason = _classify_tombstone(synd_data)
                tombstone_hint = (err_code, reason)
                tried_backends.append({
                    "backend": "syndication",
                    "ok": False,
                    "error_code": err_code,
                    "reason": reason,
                })
            elif synd_data.get("text") is not None or synd_data.get("note_tweet") is not None:
                post = _normalize_syndication_tweet(
                    synd_data,
                    resolve_tco=resolve_tco,
                    tco_resolver=tco_resolver,
                    depth=depth,
                )
                tried_backends.append({"backend": "syndication", "ok": True})
                if enable_mirrors and post.get("is_truncated"):
                    _enrich_long_form_text(
                        post,
                        timeout=timeout,
                        user_agent=user_agent,
                        resolve_tco=resolve_tco,
                        http_get_json=http_get_json,
                        tco_resolver=tco_resolver,
                        tried_backends=tried_backends,
                    )
                embedded_parent = synd_data.get("parent") if isinstance(synd_data.get("parent"), dict) else None
                res = {
                    "ok": True,
                    "backend": "syndication",
                    "tried_backends": tried_backends,
                    "post": post,
                    "_embedded_parent": embedded_parent,
                }
                if disk_cache is not None:
                    disk_cache.set(status_id, enable_mirrors, resolve_tco, res)
                return res
            else:
                tried_backends.append({
                    "backend": "syndication",
                    "ok": False,
                    "error_code": "not_found",
                    "reason": f"Syndication returned empty or unrecognized payload (typename={typename}).",
                })
        else:
            tried_backends.append({
                "backend": "syndication",
                "ok": False,
                **(synd_err or {"error_code": "network_error", "reason": "Unknown error"}),
            })

        # Backend 2: Twitter oEmbed API
        oembed_url = (
            "https://publish.twitter.com/oembed?"
            + urllib.parse.urlencode({"url": f"https://x.com/i/status/{status_id}", "omit_script": "true"})
        )
        oembed_data, oembed_err = http_get_json(oembed_url, timeout=timeout, user_agent=user_agent)
        if oembed_data is not None and oembed_data.get("html"):
            oembed_mismatch = _oembed_mismatched_id(oembed_data, status_id)
            if oembed_mismatch is not None:
                tried_backends.append({
                    "backend": "oembed",
                    "ok": False,
                    "error_code": "id_mismatch",
                    "reason": f"oEmbed answered for status {oembed_mismatch}, not {status_id}.",
                })
            else:
                post = _parse_oembed_payload(
                    oembed_data,
                    status_id,
                    resolve_tco=resolve_tco,
                    tco_resolver=tco_resolver,
                )
                tried_backends.append({"backend": "oembed", "ok": True})
                res = {
                    "ok": True,
                    "backend": "oembed",
                    "tried_backends": tried_backends,
                    "post": post,
                    "_embedded_parent": None,
                }
                if disk_cache is not None:
                    disk_cache.set(status_id, enable_mirrors, resolve_tco, res)
                return res
        else:
            tried_backends.append({
                "backend": "oembed",
                "ok": False,
                **(oembed_err or {"error_code": "empty_response", "reason": "oEmbed returned no HTML."}),
            })

        # Backends 3 & 4: Optional public mirror fallbacks (fxtwitter -> vxtwitter)
        if enable_mirrors:
            fx_url = f"https://api.fxtwitter.com/status/{status_id}"
            fx_data, fx_err = http_get_json(fx_url, timeout=timeout, user_agent=user_agent)
            fx_tweet, fx_id = _mirror_tweet("fxtwitter", fx_data) if fx_data is not None else (None, "")
            if fx_tweet is not None and fx_id != status_id:
                fx_err = _id_mismatch(status_id, fx_id)
            elif fx_tweet is not None:
                post = _normalize_fxtwitter_tweet(
                    fx_tweet,
                    status_id,
                    resolve_tco=resolve_tco,
                    tco_resolver=tco_resolver,
                    depth=depth,
                )
                tried_backends.append({"backend": "fxtwitter", "ok": True})
                res = {
                    "ok": True,
                    "backend": "fxtwitter",
                    "tried_backends": tried_backends,
                    "post": post,
                    "_embedded_parent": None,
                }
                if disk_cache is not None:
                    disk_cache.set(status_id, enable_mirrors, resolve_tco, res)
                return res
            tried_backends.append({
                "backend": "fxtwitter",
                "ok": False,
                **(fx_err or {"error_code": "not_found", "reason": "fxtwitter returned no tweet object."}),
            })

            vx_url = f"https://api.vxtwitter.com/Twitter/status/{status_id}"
            vx_data, vx_err = http_get_json(vx_url, timeout=timeout, user_agent=user_agent)
            vx_tweet, vx_id = _mirror_tweet("vxtwitter", vx_data) if vx_data is not None else (None, "")
            if vx_tweet is not None and vx_id != status_id:
                vx_err = _id_mismatch(status_id, vx_id)
            elif vx_tweet is not None:
                post = _normalize_vxtwitter_payload(
                    vx_data,
                    status_id,
                    resolve_tco=resolve_tco,
                    tco_resolver=tco_resolver,
                )
                if post is not None:
                    tried_backends.append({"backend": "vxtwitter", "ok": True})
                    res = {
                        "ok": True,
                        "backend": "vxtwitter",
                        "tried_backends": tried_backends,
                        "post": post,
                        "_embedded_parent": None,
                    }
                    if disk_cache is not None:
                        disk_cache.set(status_id, enable_mirrors, resolve_tco, res)
                    return res
            tried_backends.append({
                "backend": "vxtwitter",
                "ok": False,
                **(vx_err or {"error_code": "not_found", "reason": "vxtwitter returned no tweet object."}),
            })

        if tombstone_hint:
            final_code, final_reason = tombstone_hint
        else:
            codes = [b.get("error_code") for b in tried_backends]
            if "auth_required" in codes:
                final_code = "auth_required"
                final_reason = "Post appears protected, suspended, or login-gated."
            elif "not_found" in codes:
                final_code = "not_found"
                final_reason = "Post does not exist or was deleted."
            elif "rate_limited" in codes:
                final_code = "rate_limited"
                final_reason = "Public endpoints are currently rate-limiting requests."
            elif all(c in ("ssl_error", "network_error", "timeout") for c in codes):
                final_code = codes[0] or "network_error"
                final_reason = "All backends failed due to network/SSL connectivity."
            else:
                final_code = codes[0] or "fetch_failed"
                final_reason = tried_backends[0].get("reason", "Failed to retrieve post.")

        return {
            "ok": False,
            "status_id": status_id,
            "snowflake_utc": decode_snowflake_utc(status_id),
            "error_code": final_code,
            "reason": final_reason,
            "tried_backends": tried_backends,
        }

    if inflight is not None:
        key = f"{status_id}:{int(enable_mirrors)}:{int(resolve_tco)}:{depth}"
        return inflight.get_or_run(key, _run)
    return _run()


def fetch_x_post(
    raw_input: str,
    *,
    timeout: float = 10.0,
    user_agent: str = DEFAULT_USER_AGENT,
    resolve_tco: bool = True,
    depth: int = 2,
    walk_thread: bool = True,
    max_parents: int = 5,
    http_get_json: Callable[..., Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]] = _http_get_json,
    tco_resolver: Callable[[str], str] = resolve_tco_url,
    enable_mirrors: bool = True,
    disk_cache: Optional[_DiskCache] = None,
    inflight: Optional[_InFlightCache] = None,
) -> Dict[str, Any]:
    """High-level entry point: validate URL, fetch post, and optionally walk parent thread."""
    status_id, parse_err = parse_status_id(raw_input)
    if parse_err or not status_id:
        return {
            "ok": False,
            "input": raw_input,
            "error_code": "invalid_url",
            "reason": parse_err or "Invalid X/Twitter status URL.",
            "tried_backends": [],
        }

    result = fetch_single_post(
        status_id,
        timeout=timeout,
        user_agent=user_agent,
        resolve_tco=resolve_tco,
        depth=depth,
        http_get_json=http_get_json,
        tco_resolver=tco_resolver,
        enable_mirrors=enable_mirrors,
        disk_cache=disk_cache,
        inflight=inflight,
    )
    if not result.get("ok"):
        result["input"] = raw_input
        return result

    post = result["post"]
    embedded_parent = result.pop("_embedded_parent", None)

    parents: List[Dict[str, Any]] = []
    if walk_thread and max_parents > 0:
        seen_ids = {status_id}
        next_parent_raw = embedded_parent
        next_parent_id = post.get("in_reply_to_status_id")
        steps = 0
        while steps < max_parents:
            if isinstance(next_parent_raw, dict) and next_parent_raw.get("id_str"):
                pid = str(next_parent_raw["id_str"])
                if pid in seen_ids:
                    break
                seen_ids.add(pid)
                p_norm = _normalize_syndication_tweet(
                    next_parent_raw,
                    resolve_tco=resolve_tco,
                    tco_resolver=tco_resolver,
                    depth=max(0, depth - 1),
                )
                parents.append(p_norm)
                next_parent_raw = (
                    next_parent_raw.get("parent")
                    if isinstance(next_parent_raw.get("parent"), dict)
                    else None
                )
                next_parent_id = p_norm.get("in_reply_to_status_id")
                steps += 1
            elif next_parent_id and next_parent_id not in seen_ids:
                seen_ids.add(next_parent_id)
                p_res = fetch_single_post(
                    next_parent_id,
                    timeout=timeout,
                    user_agent=user_agent,
                    resolve_tco=resolve_tco,
                    depth=max(0, depth - 1),
                    http_get_json=http_get_json,
                    tco_resolver=tco_resolver,
                    enable_mirrors=enable_mirrors,
                    disk_cache=disk_cache,
                    inflight=inflight,
                )
                if not p_res.get("ok"):
                    break
                p_post = p_res["post"]
                parents.append(p_post)
                next_parent_raw = p_res.get("_embedded_parent")
                next_parent_id = p_post.get("in_reply_to_status_id")
                steps += 1
            else:
                break

    if parents:
        parents.reverse()
        post["thread_parents"] = parents

    out: Dict[str, Any] = {
        "ok": True,
        "input": raw_input,
        "backend": result["backend"],
        "tried_backends": result["tried_backends"],
        "post": post,
    }
    if result.get("cached"):
        out["cached"] = True
        out["cached_at"] = result.get("cached_at")
        out["cache_age_s"] = result.get("cache_age_s")
    return out


def _fxtwitter_meta(tweet: Dict[str, Any]) -> Dict[str, Any]:
    author = tweet.get("author") if isinstance(tweet.get("author"), dict) else {}
    website = author.get("website")
    note = tweet.get("community_note")
    quote = tweet.get("quote") if isinstance(tweet.get("quote"), dict) else {}
    reply_to = str(tweet.get("replying_to_status") or "")
    return {
        "source": "fxtwitter",
        "author_id": str(author.get("id") or ""),
        "author_handle": str(author.get("screen_name") or ""),
        "author_website": str((website.get("url") if isinstance(website, dict) else website) or ""),
        "author_bio": str(author.get("description") or ""),
        "profile_checked": bool(author.get("id")) and "description" in author,
        "community_note": str((note.get("text") if isinstance(note, dict) else note) or "") or None,
        "reply_to": reply_to,
        "reply_known": bool(reply_to) or not tweet.get("replying_to"),
        "quoted_id": str(quote.get("id")) if _is_status_id(quote.get("id")) else "",
    }


def _syndication_meta(data: Dict[str, Any]) -> Dict[str, Any]:
    user = data.get("user") if isinstance(data.get("user"), dict) else {}
    pivot = data.get("birdwatch_pivot") if isinstance(data.get("birdwatch_pivot"), dict) else {}
    note = pivot.get("subtitle") if isinstance(pivot.get("subtitle"), dict) else {}
    quote = data.get("quoted_tweet") if isinstance(data.get("quoted_tweet"), dict) else {}
    return {
        "source": "syndication",
        "author_id": str(user.get("id_str") or ""),
        "author_handle": str(user.get("screen_name") or ""),
        "profile_checked": False,  # syndication carries no bio or website
        "community_note": str(note.get("text") or "") or None,
        "reply_to": str(data.get("in_reply_to_status_id_str") or ""),
        "reply_known": True,
        "quoted_id": str(quote.get("id_str") or ""),
    }


def fetch_post_meta(
    status_id: str,
    *,
    enable_mirrors: bool = True,
    timeout: float = 10.0,
    user_agent: str = DEFAULT_USER_AGENT,
    http_get_json: Callable[..., Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]] = _http_get_json,
) -> Optional[Dict[str, Any]]:
    """Author identity, profile, community note and reply link for --provenance only."""
    meta: Optional[Dict[str, Any]] = None
    if enable_mirrors:
        data, _ = http_get_json(f"https://api.fxtwitter.com/status/{status_id}", timeout=timeout, user_agent=user_agent)
        tweet, got_id = _mirror_tweet("fxtwitter", data) if data is not None else (None, "")
        if tweet is not None and got_id == status_id:
            meta = _fxtwitter_meta(tweet)
            if meta["community_note"]:
                return meta
    url = (
        f"https://cdn.syndication.twimg.com/tweet-result?id={status_id}&lang=en"
        f"&token={compute_syndication_token(status_id)}"
    )
    data, _ = http_get_json(url, timeout=timeout, user_agent=user_agent)
    if data is None or not isinstance(data.get("user"), dict) or str(data.get("id_str") or status_id) != status_id:
        return meta
    official = _syndication_meta(data)
    if meta is None:
        return official
    # The mirror's profile fields stay; a note only the official payload carries is merged in.
    return {**meta, "community_note": official["community_note"]}


def fetch_subject_profile(
    raw: str,
    meta: Dict[str, Dict[str, Any]],
    *,
    enable_mirrors: bool = True,
    timeout: float = 10.0,
    user_agent: str = DEFAULT_USER_AGENT,
    http_get_json: Callable[..., Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]] = _http_get_json,
) -> Dict[str, Any]:
    """Resolve a --subject (@handle, profile URL or numeric author ID) to {handle, author_id, website}."""
    token = raw.strip().rstrip("/").rsplit("/", 1)[-1].lstrip("@")
    numeric = token.isdigit()
    out: Dict[str, Any] = {"input": raw, "handle": "" if numeric else token, "author_id": token if numeric else "",
                           "website": ""}
    if not numeric and enable_mirrors and xpf_discover.HANDLE_RE.match(token):
        data, _ = http_get_json(f"https://api.fxtwitter.com/{token}", timeout=timeout, user_agent=user_agent)
        user = data.get("user") if data is not None and isinstance(data.get("user"), dict) else {}
        if str(user.get("screen_name") or "").lower() == token.lower():
            website = user.get("website")
            out["author_id"] = str(user.get("id") or "")
            out["website"] = str((website.get("url") if isinstance(website, dict) else website) or "")
    for _, info in sorted(meta.items()):
        same = info.get("author_id") == token if numeric else str(info.get("author_handle")).lower() == token.lower()
        if same and info.get("author_id"):
            out["author_id"] = out["author_id"] or info["author_id"]
            out["handle"] = out["handle"] or info.get("author_handle", "")
            out["website"] = out["website"] or info.get("author_website", "")
    return out


def build_provenance(
    results: List[Dict[str, Any]],
    *,
    subjects: List[str],
    subject_urls: List[str],
    workers: int = DEFAULT_WORKERS,
    enable_mirrors: bool = True,
    timeout: float = 10.0,
    user_agent: str = DEFAULT_USER_AGENT,
    extra_gaps: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Collect per-post metadata, then run the offline ledger over the hydrated results."""
    options = {"enable_mirrors": enable_mirrors, "timeout": timeout, "user_agent": user_agent}
    ids = sorted(xpf_provenance.build_graph(results, {}), key=int)
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(workers, MAX_WORKERS))) as ex:
        fetched = ex.map(lambda sid: fetch_post_meta(sid, **options), ids)
        meta = {sid: info for sid, info in zip(ids, fetched) if info}
    profiles = [fetch_subject_profile(raw, meta, **options) for raw in subjects]
    return xpf_provenance.analyze(results, meta, profiles, subject_urls, extra_gaps or [])


def fetch_x_posts_batch(
    raw_inputs: List[str],
    *,
    workers: int = DEFAULT_WORKERS,
    timeout: float = 10.0,
    user_agent: str = DEFAULT_USER_AGENT,
    resolve_tco: bool = True,
    depth: int = 2,
    walk_thread: bool = True,
    max_parents: int = 5,
    http_get_json: Callable[..., Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]] = _http_get_json,
    tco_resolver: Callable[[str], str] = resolve_tco_url,
    enable_mirrors: bool = True,
    disk_cache: Optional[_DiskCache] = None,
    query_provenance: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Deduplicate and hydrate a batch of X status URLs/IDs with bounded concurrency."""
    t0 = time.perf_counter()
    deduped_inputs: List[str] = []
    seen_ids: set[str] = set()
    for item in raw_inputs:
        sid, err = parse_status_id(item)
        if err or not sid:
            deduped_inputs.append(item)
        elif sid not in seen_ids:
            seen_ids.add(sid)
            deduped_inputs.append(item)

    inflight = _InFlightCache()
    max_workers = max(1, min(int(workers), MAX_WORKERS))
    results: List[Optional[Dict[str, Any]]] = [None] * len(deduped_inputs)

    def _work(idx: int, raw: str) -> Tuple[int, Dict[str, Any]]:
        res = fetch_x_post(
            raw,
            timeout=timeout,
            user_agent=user_agent,
            resolve_tco=resolve_tco,
            depth=depth,
            walk_thread=walk_thread,
            max_parents=max_parents,
            http_get_json=http_get_json,
            tco_resolver=tco_resolver,
            enable_mirrors=enable_mirrors,
            disk_cache=disk_cache,
            inflight=inflight,
        )
        return idx, res

    if len(deduped_inputs) <= 1 or max_workers == 1:
        for i, raw in enumerate(deduped_inputs):
            _, results[i] = _work(i, raw)
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(max_workers, len(deduped_inputs))) as ex:
            futs = [ex.submit(_work, i, raw) for i, raw in enumerate(deduped_inputs)]
            for fut in concurrent.futures.as_completed(futs):
                idx, res = fut.result()
                results[idx] = res

    final_results = [r for r in results if r is not None]
    summary = _summarize(final_results, len(raw_inputs), len(deduped_inputs), t0)
    return {
        "ok": summary["succeeded"] > 0,
        "mode": "search" if query_provenance is not None else "batch",
        "query_provenance": query_provenance,
        "summary": summary,
        "results": final_results,
    }


def _summarize(results: List[Dict[str, Any]], requested: int, unique: int, started: float) -> Dict[str, Any]:
    succeeded = sum(1 for r in results if r.get("ok"))
    return {
        "requested": requested,
        "unique_inputs": unique,
        "succeeded": succeeded,
        "failed": len(results) - succeeded,
        "cached": sum(1 for r in results if r.get("cached")),
        "rate_limited": sum(1 for r in results if r.get("error_code") == "rate_limited"),
        "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 1),
    }


def _exit_code(summary: Dict[str, Any]) -> int:
    if summary["succeeded"] == 0:
        return 1
    return 2 if summary["failed"] > 0 else 0


def _read_stdin_inputs() -> List[str]:
    text = sys.stdin.read()
    tokens: List[str] = []
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        for tok in line.split():
            if tok:
                tokens.append(tok)
    return tokens


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Fetch or search public X (Twitter) posts as structured JSON without API keys or cookies."
    )
    parser.add_argument("urls_or_ids", nargs="*", help="One or more X/Twitter status URLs or numeric status IDs")
    parser.add_argument("--stdin", action="store_true", help="Read whitespace/newline-separated URLs or IDs from stdin")
    parser.add_argument("--search", action="append", default=None, help="Discovery query; repeat for query variants")
    parser.add_argument("--search-backend", default="auto", choices=["auto", "bing_rss", "ddg_html", "searxng"], help="Legacy selector: auto or searxng (bing_rss/ddg_html were removed)")
    parser.add_argument("--channels", action="append", default=None, help=f"Comma list: auto, keyed, {', '.join(xpf_discover.ALL_CHANNELS)}")
    parser.add_argument("--snowball", type=int, default=0, help=f"Expansion hops from hydrated posts (max {xpf_discover.MAX_SNOWBALL})")
    parser.add_argument("--max-hydrate", type=int, default=xpf_discover.DEFAULT_MAX_HYDRATE, help=f"Max discovered posts to hydrate (default: {xpf_discover.DEFAULT_MAX_HYDRATE}, cap: {xpf_discover.MAX_HYDRATE_CAP})")
    parser.add_argument("--limit", type=int, default=None, help="Tighter cap on discovered posts to hydrate")
    parser.add_argument("--provenance", action="store_true", help="Add a numeric-claim evidence ledger and gap_ledger")
    parser.add_argument("--subject", action="append", default=None, help="Author of the claims under test: @handle or author ID; repeatable, implies --provenance")
    parser.add_argument("--subject-url", action="append", default=None, help="Subject's project or site URL; repeatable, implies --provenance")
    parser.add_argument("--workers", type=int, default=DEFAULT_WORKERS, help=f"Parallel worker count (default: {DEFAULT_WORKERS}, max: {MAX_WORKERS})")
    parser.add_argument("--fast", action="store_true", help="Fast path: skip parent thread walk and residual t.co HEAD resolution")
    parser.add_argument("--no-thread", action="store_true", help="Do not walk parent replies")
    parser.add_argument("--max-parents", type=int, default=5, help="Max parent replies to walk (default: 5)")
    parser.add_argument("--depth", type=int, default=2, help="Max quote-tweet nesting depth (default: 2)")
    parser.add_argument("--no-resolve-tco", action="store_true", help="Skip HTTP HEAD expansion of residual t.co links")
    parser.add_argument("--no-mirrors", action="store_true", help="Disable fxtwitter/vxtwitter enrichment and fallback")
    parser.add_argument("--no-cache", action="store_true", help="Bypass local disk cache")
    parser.add_argument("--cache-ttl", type=int, default=DEFAULT_CACHE_TTL, help=f"Local cache TTL in seconds (default: {DEFAULT_CACHE_TTL})")
    parser.add_argument("--cache-dir", default=None, help="Override local cache directory")
    parser.add_argument("--timeout", type=float, default=10.0, help="HTTP timeout in seconds (default: 10)")
    parser.add_argument("--user-agent", default=DEFAULT_USER_AGENT, help="Custom User-Agent header for hydration")
    parser.add_argument("--compact", action="store_true", help="Emit single-line JSON")
    parser.add_argument("--ndjson", action="store_true", help="In batch/search mode, emit one JSON object per line")
    return parser


def _write_json(payload: Dict[str, Any], indent: Optional[int]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=indent) + "\n")


def _write_batch(batch: Dict[str, Any], args: argparse.Namespace) -> None:
    if args.ndjson:
        for item in batch["results"]:
            sys.stdout.write(json.dumps(item, ensure_ascii=False) + "\n")
    else:
        _write_json(batch, None if args.compact else 2)


def _search_failure(error_code: str, reason: str, queries: List[str], coverage: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "ok": False,
        "mode": "search",
        "error_code": error_code,
        "reason": reason,
        "query_provenance": {
            "query": queries[0] if queries else None,
            "queries": queries,
            "tried_search_backends": [
                {"backend": name, "ok": False, "error_code": entry.get("error_code")}
                for name, entry in coverage.items()
            ],
            "discovered_count": 0,
        },
        "coverage": coverage,
        "summary": _summarize([], 0, 0, time.perf_counter()),
        "results": [],
    }


def _discovery_output(queries: List[str], report: Dict[str, Any], started: float) -> Dict[str, Any]:
    results = report["results"]
    coverage = report["coverage"]
    summary = _summarize(results, len(results), len(results), started)
    out: Dict[str, Any] = {
        "ok": summary["succeeded"] > 0,
        "mode": "search" if queries else "snowball",
        "query_provenance": {
            "query": queries[0] if queries else None,
            "queries": queries,
            "backend": "fanout",
            "tried_search_backends": [
                {"backend": name, "ok": entry["status"] == "ok", "count": entry["candidates"],
                 **({"error_code": entry["error_code"]} if "error_code" in entry else {})}
                for name, entry in coverage.items()
            ],
            "discovered_count": report["discovery"]["candidates"],
        },
        "summary": summary,
        **report,
    }
    if not out["ok"]:
        codes = [e.get("error_code") for e in coverage.values()]
        blocked = next((c for c in ("captcha_challenge", "rate_limited", "auth_required") if c in codes), None)
        out["error_code"] = blocked or "no_results"
        out["reason"] = "No readable, matching public X posts were found. See coverage and blind_spots."
    return out


def _run_discovery(
    parser: argparse.ArgumentParser, args: argparse.Namespace, inputs: List[str], options: Dict[str, Any]
) -> int:
    started = time.perf_counter()
    queries = [q.strip() for q in args.search or [] if q.strip()]
    requested = args.channels or (["searxng"] if args.search_backend == "searxng" else None)
    try:
        channels = xpf_discover.resolve_channels(requested, os.environ)
    except ValueError as exc:
        parser.error(str(exc))
    removed = sorted(xpf_discover.REMOVED_BACKENDS & {args.search_backend, *channels})
    if removed:
        coverage = {
            name: {"status": "removed", "error_code": "backend_removed", "requests": 0, "candidates": 0}
            for name in removed
        }
        reason = (
            f"Search backend {', '.join(removed)} was removed: it scraped pages that answer with anti-bot "
            "challenges. Use --channels, or agent web search piped into batch mode."
        )
        _write_json(_search_failure("backend_removed", reason, queries, coverage), None if args.compact else 2)
        return 1
    if args.search is not None and not queries:
        _write_json(_search_failure("invalid_query", "Search query cannot be empty.", [], {}),
                    None if args.compact else 2)
        return 1

    discovery = xpf_discover.Discovery(
        channels,
        queries=queries,
        handles=[h for h in (s.lstrip("@") for s in args.subject or []) if not h.isdigit()],
        timeout=args.timeout,
    )
    caps = [args.max_hydrate] + ([args.limit] if args.limit is not None else [])
    report = xpf_discover.run_pipeline(
        discovery,
        lambda ids: fetch_x_posts_batch(ids, **options)["results"],
        seed_results=fetch_x_posts_batch(inputs, **options)["results"] if inputs else [],
        snowball=args.snowball,
        max_hydrate=min(caps),
    )
    out = _discovery_output(queries, report, started)
    if args.provenance:
        out.update(_cli_provenance(args, report["results"], report["blind_spots"]))
    _write_batch(out, args)
    return _exit_code(out["summary"])


def _cli_provenance(
    args: argparse.Namespace, results: List[Dict[str, Any]], extra_gaps: Optional[List[Dict[str, Any]]] = None
) -> Dict[str, Any]:
    return build_provenance(
        results,
        subjects=args.subject or [],
        subject_urls=args.subject_url or [],
        workers=args.workers,
        enable_mirrors=not args.no_mirrors,
        timeout=args.timeout,
        user_agent=args.user_agent,
        extra_gaps=extra_gaps,
    )


def main(argv: Optional[List[str]] = None) -> int:
    _configure_utf8_io()
    parser = _build_parser()
    args = parser.parse_args(argv)
    args.provenance = bool(args.provenance or args.subject or args.subject_url)
    discovering = args.search is not None or args.snowball > 0
    if args.channels and not discovering:
        parser.error("--channels needs --search or --snowball.")
    if args.provenance and args.ndjson:
        parser.error("--ndjson cannot carry the --provenance ledger.")

    options: Dict[str, Any] = {
        "workers": args.workers,
        "timeout": args.timeout,
        "user_agent": args.user_agent,
        "resolve_tco": not (args.no_resolve_tco or args.fast),
        "depth": args.depth,
        "walk_thread": not (args.no_thread or args.fast),
        "max_parents": args.max_parents,
        "enable_mirrors": not args.no_mirrors,
        "disk_cache": None if args.no_cache else _DiskCache(
            cache_dir=Path(args.cache_dir) if args.cache_dir else None,
            ttl=args.cache_ttl,
        ),
    }
    indent = None if args.compact else 2

    try:
        inputs: List[str] = list(args.urls_or_ids)
        if args.stdin:
            inputs.extend(_read_stdin_inputs())

        if discovering:
            return _run_discovery(parser, args, inputs, options)

        if not inputs:
            parser.error("Provide at least one URL/ID, --stdin, or --search.")

        # Single-item mode (preserves v1.x JSON contract)
        if len(inputs) == 1 and not args.stdin and not args.ndjson:
            single = {k: v for k, v in options.items() if k != "workers"}
            out = fetch_x_post(inputs[0], **single)
            if args.provenance:
                out.update(_cli_provenance(args, [out]))
            _write_json(out, indent)
            return 0 if out.get("ok") else 1

        # Batch mode
        batch = fetch_x_posts_batch(inputs, **options)
        if args.provenance:
            batch.update(_cli_provenance(args, batch["results"]))
        _write_batch(batch, args)
        return _exit_code(batch["summary"])
    finally:
        _DEFAULT_POOL.close_all()


if __name__ == "__main__":
    raise SystemExit(main())
