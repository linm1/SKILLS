#!/usr/bin/env python3
"""Multi-channel discovery of public X status IDs, plus snowball expansion (stdlib only).

Discovery only ever yields candidate status IDs and off-X context. Every ID is
hydrated by the caller through the normal backend ladder before it is reported.
A channel that answers with a challenge, auth wall or rate limit is marked
`blocked` and receives no further request in that run.
"""

from __future__ import annotations

import concurrent.futures
import datetime
import functools
import html
import ipaddress
import json
import math
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, Iterator, List, Mapping, Optional, Sequence, Tuple

USER_AGENT = "x-post-fetch/2.0 (Python stdlib)"

DISCOVERY_HOSTS = frozenset({
    "hn.algolia.com",
    "api.github.com",
    "web.archive.org",
    "api.x.ai",
    "api.x.com",
    "api.search.brave.com",
    "api.exa.ai",
    "api.tavily.com",
})
# A user-configured SearXNG instance is the one host outside the list; it may never be one of these.
NEVER_SEARXNG_HOSTS = ("bing.com", "duckduckgo.com", "google.com", "x.com", "twitter.com")

REMOVED_BACKENDS = frozenset({"bing_rss", "ddg_html"})
ZERO_KEY_CHANNELS = ("hn_algolia", "github_issues", "searxng", "wayback_cdx")
KEYED_ENV = {
    "xai_x_search": "XAI_API_KEY",
    "x_api_v2": "X_BEARER_TOKEN",
    "brave": "BRAVE_SEARCH_API_KEY",
    "exa": "EXA_API_KEY",
    "tavily": "TAVILY_API_KEY",
}
ALL_CHANNELS = ZERO_KEY_CHANNELS + tuple(KEYED_ENV)
SEARXNG_ENV = "X_POST_FETCH_SEARXNG_URL"
XAI_MODEL_ENV = "X_POST_FETCH_XAI_MODEL"
XAI_DEFAULT_MODEL = "grok-4.7"

DEFAULT_MAX_HYDRATE = 50
MAX_HYDRATE_CAP = 200
MAX_SNOWBALL = 3
MAX_REVERSE_URLS = 5
HN_THREADS = 5
MAX_CONTEXT_HITS = 50
LINK_WINDOW = 200
MAX_RESPONSE_BYTES = 8_000_000
WAYBACK_WINDOW_DAYS = 90
WAYBACK_TIMEOUT = 30.0  # CDX prefix queries are slow; still one request, never retried
LLM_TIMEOUT = 120.0
# GitHub allows 10 unauthenticated searches a minute; stay under it within one run.
REQUEST_BUDGETS = {"github_issues": 9, "xai_x_search": 6}
DEFAULT_BUDGET = 30

# The one grammar for status links found in text or URLs; xpf_provenance uses it too.
STATUS_URL_RE = re.compile(
    r"https?://(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com/"
    r"[A-Za-z0-9_]{1,15}(?:/web)?/status(?:es)?/(\d{5,20})(?!\d)"  # the first segment also covers i/ and i/web/
)
STATUS_ID_RE = re.compile(r"^\d{5,20}$")
HANDLE_RE = re.compile(r"^[A-Za-z0-9_]{1,15}$")
CHALLENGE_MARKERS = (
    "captcha", "verify you are human", "unusual traffic", "anomaly-modal",
    "cf-challenge", "just a moment", "enable javascript and cookies", "bot check",
)
STOPWORDS = frozenset({"a", "an", "and", "the", "of", "for", "to", "in", "on", "or", "with"})
NON_ARTIFACT_HOSTS = ("x.com", "twitter.com", "t.co", "fxtwitter.com", "vxtwitter.com", "pic.twitter.com")

Response = Tuple[int, Dict[str, str], bytes]
Transport = Callable[[str, str, Dict[str, str], Optional[bytes], float], Response]
Item = Dict[str, Any]
Hydrate = Callable[[List[str]], List[Dict[str, Any]]]


class ChannelError(Exception):
    def __init__(self, status: str, error_code: str, reason: str) -> None:
        super().__init__(reason)
        self.status = status
        self.error_code = error_code
        self.reason = reason


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect from a search API is a login or challenge page; never follow it."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


def http_transport(method: str, url: str, headers: Dict[str, str], body: Optional[bytes], timeout: float) -> Response:
    """Exactly one request: no retries, no redirects, no cookies."""
    request = urllib.request.Request(url, data=body, headers=headers, method=method)
    opener = urllib.request.build_opener(_NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read(MAX_RESPONSE_BYTES)
    except urllib.error.HTTPError as exc:
        with exc:
            return exc.code, {k.lower(): v for k, v in exc.headers.items()}, exc.read(65536)


def _classify_response(status: int, headers: Mapping[str, str], body: bytes, host: str) -> Any:
    """Return decoded JSON, or raise ChannelError. Reasons never include headers or bodies."""
    text = body.decode("utf-8", errors="replace")
    challenged = any(marker in text[:20000].lower() for marker in CHALLENGE_MARKERS)
    where = f"HTTP {status} from {host}"
    if status == 429 or (status == 403 and headers.get("x-ratelimit-remaining") == "0"):
        raise ChannelError("blocked", "rate_limited", where)
    if status in (401, 403) or (status == 400 and "api key" in text[:2000].lower()):
        raise ChannelError("blocked", "auth_required", where)
    if status == 202 or 300 <= status < 400:
        raise ChannelError("blocked", "captcha_challenge", where)
    if status >= 400:
        if challenged:
            raise ChannelError("blocked", "captcha_challenge", where)
        raise ChannelError("error", "http_error", where)
    try:
        return json.loads(text)
    except (json.JSONDecodeError, RecursionError):
        if challenged:
            raise ChannelError("blocked", "captcha_challenge", f"Challenge page from {host}") from None
        raise ChannelError("error", "invalid_json", f"Non-JSON payload from {host}") from None


def _utc_today() -> datetime.date:
    return datetime.datetime.now(datetime.timezone.utc).date()


def _private_host(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    return address.is_loopback or (address.is_private and not address.is_link_local and not address.is_unspecified)


def _searxng_allowed(url: urllib.parse.SplitResult, base: str) -> bool:
    """Only the configured host and port, without userinfo; plain http only on a local or private address."""
    try:
        configured = urllib.parse.urlsplit(base)
        ports = [
            u.port if u.port is not None else {"http": 80, "https": 443}.get(u.scheme)
            for u in (url, configured)
        ]
    except ValueError:
        return False
    host = (url.hostname or "").lower()
    if not host or host != (configured.hostname or "").lower() or ports[0] != ports[1]:
        return False
    if any(u.username is not None or u.password is not None for u in (url, configured)):
        return False
    if any(host.rstrip(".") == h or host.rstrip(".").endswith("." + h) for h in NEVER_SEARXNG_HOSTS):
        return False
    return url.scheme == "https" or (url.scheme == "http" and _private_host(host))


class ChannelSession:
    """Per-run state of one channel: host check, request budget and blocked latch."""

    def __init__(self, name: str, transport: Transport, timeout: float, env: Mapping[str, str]) -> None:
        self.name = name
        self.env = env
        self.requests = 0
        self.elapsed_ms = 0.0
        self.failure: Optional[ChannelError] = None
        self.found: set[str] = set()
        self._transport = transport
        self._timeout = timeout
        self._halted: Optional[ChannelError] = None
        self._budget = REQUEST_BUDGETS.get(name, DEFAULT_BUDGET)

    def _allowed(self, parsed: urllib.parse.SplitResult) -> bool:
        if self.name == "searxng":
            return _searxng_allowed(parsed, self.env.get(SEARXNG_ENV, "").strip())
        return parsed.scheme == "https" and (parsed.hostname or "").lower() in DISCOVERY_HOSTS

    def fetch_json(
        self,
        url: str,
        *,
        headers: Optional[Dict[str, str]] = None,
        payload: Optional[Dict[str, Any]] = None,
        timeout: Optional[float] = None,
    ) -> Any:
        if self._halted is not None:
            raise self._halted
        parsed = urllib.parse.urlsplit(url)
        if not self._allowed(parsed):
            self.halt(ChannelError("blocked", "host_not_allowed", f"Host '{parsed.hostname}' is not allowed"))
        if self.requests >= self._budget:
            self.halt(ChannelError("budget_exhausted", "budget_exhausted", f"Request budget {self._budget} used up"))
        self.requests += 1
        send = {"User-Agent": USER_AGENT, "Accept": "application/json", **(headers or {})}
        body = None
        if payload is not None:
            send["Content-Type"] = "application/json"
            body = json.dumps(payload).encode("utf-8")
        try:
            status, resp_headers, raw = self._transport(
                "GET" if body is None else "POST", url, send, body, timeout or self._timeout
            )
        except ChannelError:  # a transport that already classified its failure, such as a replay miss
            raise
        except Exception as exc:  # network layer: report the class only, messages may echo request data
            raise ChannelError("error", "network_error", f"{type(exc).__name__} from {parsed.hostname}") from None
        try:
            return _classify_response(status, resp_headers, raw, parsed.hostname or "")
        except ChannelError as err:
            if err.status == "blocked":
                self.halt(err)
            raise

    def halt(self, err: ChannelError) -> None:
        """Latch: every later request on this channel raises the same error."""
        self._halted = err
        raise err

    def collect(self, produce: Callable[[], Iterator[Item]]) -> List[Item]:
        """Drain one adapter call, keeping whatever arrived before a failure."""
        items: List[Item] = []
        started = time.perf_counter()
        try:
            for item in produce():
                items.append(item)
        except ChannelError as err:
            if self.failure is None or err.status == "blocked":
                self.failure = err
        except Exception as exc:  # a hostile payload must not take down the run
            self.failure = ChannelError("error", "invalid_payload", type(exc).__name__)
        self.elapsed_ms += (time.perf_counter() - started) * 1000.0
        return items

    def coverage(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "status": "ok",
            "requests": self.requests,
            "candidates": len(self.found),
            "elapsed_ms": round(self.elapsed_ms, 1),
        }
        if self.failure is not None:
            out.update(status=self.failure.status, error_code=self.failure.error_code, reason=self.failure.reason)
        return out


# --- channel adapters ---------------------------------------------------------

def _dicts(value: Any) -> List[Dict[str, Any]]:
    return [v for v in value if isinstance(v, dict)] if isinstance(value, list) else []


def _obj(value: Any) -> Dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _str(value: Any) -> str:
    return value if isinstance(value, str) else ""


def extract_status_ids(*texts: str) -> List[str]:
    found: Dict[str, None] = {}
    for text in texts:
        for match in STATUS_URL_RE.finditer(html.unescape(text or "")):
            found.setdefault(match.group(1))
    return list(found)


def _item(kind: str, url: str, title: str = "", text: str = "", ids: Optional[List[str]] = None) -> Item:
    return {
        "kind": kind,
        "url": url,
        "title": html.unescape(title)[:200],
        "text": text,
        "status_ids": extract_status_ids(url, title, text) if ids is None else ids,
    }


def _hn_items(data: Any) -> Iterator[Item]:
    for hit in _dicts(_obj(data).get("hits")):
        object_id = _str(hit.get("objectID"))
        if not object_id.isdigit():
            continue
        link = _str(hit.get("url"))
        title = _str(hit.get("title")) or _str(hit.get("story_title"))
        body = " ".join((link, _str(hit.get("comment_text")), _str(hit.get("story_text"))))
        kind = "hn_comment" if hit.get("comment_text") else "hn_story"
        yield _item(kind, f"https://news.ycombinator.com/item?id={object_id}", title, body)


def _hn_search(session: ChannelSession, query: str, **params: Any) -> Iterator[Item]:
    url = "https://hn.algolia.com/api/v1/search?" + urllib.parse.urlencode(
        {"query": query, "tags": "(story,comment)", "typoTolerance": "false", **params}
    )
    yield from _hn_items(session.fetch_json(url))


def hn_algolia(session: ChannelSession, query: str) -> Iterator[Item]:
    """Stories and comments for the query, then the status links inside its top story threads."""
    stories: List[str] = []
    for text in (query, f"{query} twitter.com", f"{query} x.com", f"{query} status"):
        for item in _hn_search(session, text, hitsPerPage=1000):
            if text == query and item["kind"] == "hn_story":
                stories.append(item["url"].rsplit("=", 1)[-1])
            yield item
    for story in stories[:HN_THREADS]:
        yield from _hn_search(session, "status", tags=f"comment,story_{story}", hitsPerPage=1000)


def _github_search(session: ChannelSession, query: str, page: int = 1) -> Iterator[Item]:
    url = "https://api.github.com/search/issues?" + urllib.parse.urlencode({"q": query, "per_page": 100, "page": page})
    data = session.fetch_json(url, headers={"Accept": "application/vnd.github+json"})
    for entry in _dicts(_obj(data).get("items")):
        link = _str(entry.get("html_url"))
        if link.startswith("https://github.com/"):
            yield _item("github_issue", link, _str(entry.get("title")), _str(entry.get("body")))


def github_issues(session: ChannelSession, query: str) -> Iterator[Item]:
    if re.fullmatch(r"\w+(?:[-.]\w+)+", query):
        query = f'"{query}"'  # GitHub would otherwise split "agent-browser" into two loose words
    yield from _github_search(session, query)
    for domain, page in (("x.com", 1), ("twitter.com", 1), ("x.com", 2)):
        yield from _github_search(session, f'{query} "{domain}" in:title,body,comments', page)


def _searxng_block(data: Mapping[str, Any]) -> Optional[str]:
    """SearXNG answers 200 and lists walled upstream engines in unresponsive_engines as [engine, message]."""
    entries = data.get("unresponsive_engines")
    reasons = [_str(e[1]).lower() for e in entries if isinstance(e, list) and len(e) >= 2] \
        if isinstance(entries, list) else []
    # shortcut: matches SearXNG's English messages; match error types if it ever exposes them in JSON.
    if any("captcha" in r or "access denied" in r for r in reasons):
        return "captcha_challenge"
    if any("too many requests" in r or "suspended" in r for r in reasons):
        return "rate_limited"
    return None


def searxng(session: ChannelSession, query: str) -> Iterator[Item]:
    base = session.env.get(SEARXNG_ENV, "").strip()
    try:
        parsed = urllib.parse.urlsplit(base)
        base_params = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
    except ValueError:
        parsed = None
        base_params = []
    for page in (1, 2, 3):
        search_params = [("q", f"site:x.com {query}"), ("format", "json"), ("pageno", str(page))]
        if parsed is not None and parsed.scheme and parsed.netloc:
            path = parsed.path.rstrip("/") + "/search"
            url = urllib.parse.urlunsplit((
                parsed.scheme, parsed.netloc, path,
                urllib.parse.urlencode(base_params + search_params), "",
            ))
        else:
            url = f"{base.rstrip('/')}/search?" + urllib.parse.urlencode(search_params)
        data = _obj(session.fetch_json(url, headers={"Accept-Language": "en"}))
        for hit in _dicts(data.get("results")):
            yield _item("search_result", _str(hit.get("url")), ids=extract_status_ids(_str(hit.get("url"))))
        code = _searxng_block(data)
        if code:
            session.halt(ChannelError("blocked", code, "SearXNG reports a walled upstream engine"))


def wayback_cdx(session: ChannelSession, handle: str, today: Optional[datetime.date] = None) -> Iterator[Item]:
    today = today or _utc_today()
    since = today - datetime.timedelta(days=WAYBACK_WINDOW_DAYS)
    for domain in ("x.com", "twitter.com"):
        url = "https://web.archive.org/cdx/search/cdx?" + urllib.parse.urlencode({
            "url": f"{domain}/{handle}/status/", "matchType": "prefix", "output": "json",
            "fl": "original", "collapse": "urlkey", "limit": 200,
            "from": since.strftime("%Y%m%d"), "to": today.strftime("%Y%m%d"),
        })
        rows = session.fetch_json(url, timeout=WAYBACK_TIMEOUT)
        for row in rows[1:] if isinstance(rows, list) else []:
            original = _str(row[0]) if isinstance(row, list) and row else ""
            yield _item("wayback_capture", original)


def _url_oracle(urls: Sequence[str]) -> Iterator[Item]:
    """Search and LLM backends contribute URLs only; their prose is never read."""
    for url in urls:
        ids = extract_status_ids(url)
        if ids:
            yield _item("search_result", url, ids=ids)


def xai_x_search(session: ChannelSession, query: str) -> Iterator[Item]:
    data = _obj(session.fetch_json(
        "https://api.x.ai/v1/responses",
        headers={"Authorization": f"Bearer {session.env.get('XAI_API_KEY', '')}"},
        payload={
            "model": session.env.get(XAI_MODEL_ENV) or XAI_DEFAULT_MODEL,
            "input": [{"role": "user", "content": (
                f"Search X for posts about: {query}. Run several searches and cite as many "
                "distinct relevant post URLs as you can."
            )}],
            "tools": [{"type": "x_search"}],
            "max_turns": 4,
        },
        timeout=LLM_TIMEOUT,
    ))
    citations = data.get("citations")
    urls = [_str(c) or _str(_obj(c).get("url")) for c in citations] if isinstance(citations, list) else []
    for output in _dicts(data.get("output")):
        for content in _dicts(output.get("content")):
            urls.extend(_str(a.get("url")) for a in _dicts(content.get("annotations")))
    yield from _url_oracle(urls)


def x_api_v2(session: ChannelSession, query: str) -> Iterator[Item]:
    url = "https://api.x.com/2/tweets/search/recent?" + urllib.parse.urlencode(
        {"query": f"{query} -is:retweet", "max_results": 100}
    )
    data = session.fetch_json(url, headers={"Authorization": f"Bearer {session.env.get('X_BEARER_TOKEN', '')}"})
    for post in _dicts(_obj(data).get("data")):
        sid = _str(post.get("id"))
        if STATUS_ID_RE.match(sid):
            yield _item("search_result", f"https://x.com/i/status/{sid}", ids=[sid])


def brave(session: ChannelSession, query: str) -> Iterator[Item]:
    for offset in (0, 1):
        url = "https://api.search.brave.com/res/v1/web/search?" + urllib.parse.urlencode(
            {"q": f"site:x.com {query}", "count": 20, "offset": offset}
        )
        data = session.fetch_json(url, headers={"X-Subscription-Token": session.env.get("BRAVE_SEARCH_API_KEY", "")})
        hits = _dicts(_obj(_obj(data).get("web")).get("results"))
        yield from _url_oracle([_str(h.get("url")) for h in hits])


def exa(session: ChannelSession, query: str) -> Iterator[Item]:
    data = session.fetch_json(
        "https://api.exa.ai/search",
        headers={"x-api-key": session.env.get("EXA_API_KEY", "")},
        payload={"query": query, "numResults": 100, "includeDomains": ["x.com", "twitter.com"]},
    )
    yield from _url_oracle([_str(h.get("url")) for h in _dicts(_obj(data).get("results"))])


def tavily(session: ChannelSession, query: str) -> Iterator[Item]:
    data = session.fetch_json(
        "https://api.tavily.com/search",
        headers={"Authorization": f"Bearer {session.env.get('TAVILY_API_KEY', '')}"},
        payload={"query": query, "max_results": 20, "include_domains": ["x.com", "twitter.com"]},
    )
    yield from _url_oracle([_str(h.get("url")) for h in _dicts(_obj(data).get("results"))])


ADAPTERS: Dict[str, Callable[[ChannelSession, str], Iterator[Item]]] = {
    "hn_algolia": hn_algolia,
    "github_issues": github_issues,
    "searxng": searxng,
    "wayback_cdx": wayback_cdx,
    "xai_x_search": xai_x_search,
    "x_api_v2": x_api_v2,
    "brave": brave,
    "exa": exa,
    "tavily": tavily,
}
OFF_X_CHANNELS = frozenset({"hn_algolia", "github_issues"})


def resolve_channels(requested: Optional[Sequence[str]], env: Mapping[str, str]) -> List[str]:
    """Expand --channels values. Keyed channels and wayback_cdx run only when named."""
    default = ["hn_algolia", "github_issues"] + (["searxng"] if env.get(SEARXNG_ENV) else [])
    groups = {"auto": default, "keyed": [c for c, var in KEYED_ENV.items() if env.get(var)]}
    names: Dict[str, None] = {}
    for value in requested or ["auto"]:
        for name in filter(None, (part.strip() for part in value.split(","))):
            for channel in groups.get(name, [name]):
                if channel not in ADAPTERS and channel not in REMOVED_BACKENDS:
                    raise ValueError(f"Unknown channel '{channel}'. Choose from: auto, keyed, {', '.join(ALL_CHANNELS)}")
                names.setdefault(channel)
    return list(names)


def _unconfigured(channel: str, env: Mapping[str, str], handles: Sequence[str]) -> Optional[str]:
    if channel in KEYED_ENV and not env.get(KEYED_ENV[channel]):
        return f"{KEYED_ENV[channel]} is not set"
    if channel == "searxng" and not env.get(SEARXNG_ENV):
        return f"{SEARXNG_ENV} is not set"
    if channel == "wayback_cdx" and not handles:
        return "needs a handle: add --subject @handle or from:handle in the query"
    return None


# --- relevance ----------------------------------------------------------------

def query_terms(query: str) -> List[str]:
    cleaned = re.sub(r"\bsite:\S+", " ", query.lower()).replace("from:", " ")
    raw = [a or b for a, b in re.findall(r'"([^"]+)"|(\S+)', cleaned)]
    terms = [re.sub(r"[\W_]+", "", term) for term in raw if term not in STOPWORDS]
    return [t[:-1] if len(t) > 4 and t.endswith("s") else t for t in terms if t]


def matches_query(haystack: str, queries: Sequence[str]) -> bool:
    """True when most terms of any query occur, ignoring case, spaces and punctuation."""
    lower = haystack.lower()
    words = set(re.findall(r"\w+", lower))
    compact = re.sub(r"[\W_]+", "", lower)
    for query in queries:
        terms = query_terms(query)
        if not terms:
            continue
        hits = sum(1 for t in terms if (t in compact if len(t) > 3 else t in words))
        if hits >= (len(terms) if len(terms) <= 2 else math.ceil(len(terms) * 2 / 3)):
            return True
    return False


def post_haystack(post: Mapping[str, Any], *, with_context: bool = True) -> str:
    parts = [_str(post.get(k)) for k in ("author_handle", "author_name", "text")]
    parts.extend(_str(u.get("expanded_url")) for u in _dicts(post.get("urls")))
    card = _obj(post.get("card"))
    parts.extend(_str(card.get(k)) for k in ("title", "description", "url"))
    if with_context:
        nested = _dicts(post.get("thread_parents")) + _dicts([post.get("quoted_tweet")])
        parts.extend(post_haystack(p, with_context=False) for p in nested)
    return " ".join(p for p in parts if p)


def link_score(item: Item, status_id: str, queries: Sequence[str]) -> int:
    """Ranking signal for one cited ID: 2 on topic right at the link, 1 elsewhere in the item, else 0."""
    if item["kind"] == "search_result":
        return 2
    text = html.unescape(item["text"])
    at = text.find(status_id)
    near = text[max(0, at - LINK_WINDOW):at + LINK_WINDOW] if at >= 0 else ""
    if matches_query(f"{item['title']} {near}", queries):
        return 2
    return int(matches_query(f"{item['title']} {text}", queries))


# --- fan-out, snowball and pipeline --------------------------------------------

class Discovery:
    """Candidates, off-X context and channel state accumulated over one run."""

    def __init__(
        self,
        channels: Sequence[str],
        *,
        queries: Sequence[str] = (),
        handles: Sequence[str] = (),
        transport: Optional[Transport] = None,
        env: Optional[Mapping[str, str]] = None,
        timeout: float = 10.0,
        today: Optional[datetime.date] = None,
    ) -> None:
        self.env = os.environ if env is None else env
        self.today = today  # fixes the wayback_cdx window; replays pass the recording date
        self.queries = [q.strip() for q in queries if q.strip()]
        from_handles = [h for q in self.queries for h in re.findall(r"\bfrom:(\w+)", q)]
        self.handles = [h for h in dict.fromkeys([*handles, *from_handles]) if HANDLE_RE.match(h)]
        self.candidates: Dict[str, Dict[str, Any]] = {}
        self.context: Dict[str, Dict[str, Any]] = {}
        self.sessions: Dict[str, ChannelSession] = {}
        self.skipped: Dict[str, str] = {}
        for name in channels:
            why = _unconfigured(name, self.env, self.handles)
            if why:
                self.skipped[name] = why
            else:
                self.sessions[name] = ChannelSession(name, transport or http_transport, timeout, self.env)

    def _merge(self, channel: str, items: Sequence[Item], via: str, force_context: bool = False) -> None:
        for item in items:
            floor = int(force_context)
            for sid in item["status_ids"]:
                self.sessions[channel].found.add(sid)
                entry = self.add_candidate(sid, via)
                entry["channels"].add(channel)
                entry["score"] = max(entry["score"], floor, link_score(item, sid, self.queries))
            relevant = force_context or matches_query(f"{item['title']} {item['text']}", self.queries)
            if channel in OFF_X_CHANNELS and relevant:
                self.context.setdefault(item["url"], {
                    "channel": channel, "kind": item["kind"], "title": item["title"],
                    "url": item["url"], "status_ids": item["status_ids"], "via": via,
                })

    def add_candidate(self, status_id: str, via: str) -> Dict[str, Any]:
        return self.candidates.setdefault(
            status_id, {"channels": set(), "via": via, "score": 0}
        )

    def search(self) -> None:
        """Run every channel in parallel; each channel handles its queries one at a time."""
        def _run(name: str) -> List[Item]:
            session = self.sessions[name]
            adapter, subjects = ADAPTERS[name], self.queries
            if name == "wayback_cdx":
                adapter, subjects = functools.partial(wayback_cdx, today=self.today), self.handles
            items: List[Item] = []
            for subject in subjects:
                items.extend(session.collect(lambda: adapter(session, subject)))
            return items

        if not self.sessions or not self.queries:
            return
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(self.sessions)) as pool:
            for name, items in zip(self.sessions, pool.map(_run, list(self.sessions))):
                self._merge(name, items, "search")

    def reverse_lookup(self, urls: Sequence[str]) -> None:
        """Find off-X items citing these URLs, and any status links inside them."""
        for url in urls:
            needle = re.sub(r"^https?://(?:www\.)?", "", url).rstrip("/")
            lookups = {
                "hn_algolia": lambda s: _hn_search(
                    s, needle, hitsPerPage=100, restrictSearchableAttributes="url,comment_text,story_text"
                ),
                "github_issues": lambda s: _github_search(s, f'"{needle}"'),
            }
            for name, lookup in lookups.items():
                session = self.sessions.get(name)
                if session is not None:
                    items = session.collect(lambda: lookup(session))
                    citing = [i for i in items if needle.lower() in html.unescape(i["text"] + i["title"]).lower()]
                    self._merge(name, citing, "reverse_url", force_context=True)

    def ranked(self, exclude: set[str]) -> List[str]:
        pending = [s for s in self.candidates if s not in exclude]
        return sorted(pending, key=lambda s: (
            -self.candidates[s]["score"], -len(self.candidates[s]["channels"]), -int(s)
        ))

    def coverage(self) -> Dict[str, Dict[str, Any]]:
        out = {name: session.coverage() for name, session in self.sessions.items()}
        for name, why in self.skipped.items():
            out[name] = {"status": "unconfigured", "requests": 0, "candidates": 0, "reason": why}
        return out


def expand_seeds(results: Sequence[Mapping[str, Any]]) -> Tuple[List[str], List[str]]:
    """Status IDs and external URLs reachable one hop from hydrated posts."""
    ids: Dict[str, None] = {}
    urls: Dict[str, None] = {}
    for result in results:
        post = _obj(result.get("post"))
        nodes = [post, *_dicts(post.get("thread_parents")), *_dicts([post.get("quoted_tweet")])]
        for node in nodes:
            own = _str(node.get("status_id"))
            links = [_str(u.get("expanded_url")) for u in _dicts(node.get("urls"))]
            links.append(_str(_obj(node.get("card")).get("url")))
            linked = extract_status_ids(_str(node.get("text")), *links)
            for sid in (own, _str(node.get("in_reply_to_status_id")), *linked):
                if STATUS_ID_RE.match(sid):
                    ids.setdefault(sid)
            for link in links:
                host = (urllib.parse.urlsplit(link).hostname or "").lower().removeprefix("www.")
                if host and host not in NON_ARTIFACT_HOSTS:
                    urls.setdefault(link)
    return list(ids), list(urls)


def result_status_id(result: Mapping[str, Any]) -> str:
    return _str(_obj(result.get("post")).get("status_id")) or _str(result.get("status_id"))


def run_pipeline(
    discovery: Discovery,
    hydrate: Hydrate,
    *,
    seed_results: Sequence[Dict[str, Any]] = (),
    snowball: int = 0,
    max_hydrate: int = DEFAULT_MAX_HYDRATE,
) -> Dict[str, Any]:
    """Search, hydrate within budget, filter by relevance, then expand `snowball` hops."""
    budget = max(0, min(int(max_hydrate), MAX_HYDRATE_CAP))
    hops = max(0, min(int(snowball), MAX_SNOWBALL))
    # Held back from the first pass so snowball finds still fit; at most half, so seeds are not starved.
    reserve = min(budget // 2, max(10, budget // 4)) if hops else 0
    seeds = list(seed_results)
    seen = {result_status_id(r) for r in seeds} - {""}
    kept: List[Dict[str, Any]] = []
    irrelevant: List[str] = []
    spent = 0
    looked_up: set[str] = set()

    def _hydrate_pending(limit: int, first: set[str] = frozenset()) -> List[Dict[str, Any]]:
        nonlocal spent
        pending = sorted(discovery.ranked(seen), key=lambda s: s not in first)  # stable: this hop's finds lead
        batch = pending[: limit - spent]
        spent += len(batch)
        seen.update(batch)
        accepted: List[Dict[str, Any]] = []
        for sid, result in zip(batch, hydrate(batch) if batch else []):
            got = result_status_id(result)
            if result.get("ok") and got != sid:
                result = {"ok": False, "status_id": sid, "error_code": "id_mismatch", "reason": (
                    f"Hydration returned post id '{got if got.isdigit() else 'missing'}', expected '{sid}'.")}
            relevant = (
                not result.get("ok")
                or not discovery.queries
                or matches_query(post_haystack(_obj(result.get("post"))), discovery.queries)
            )
            if relevant:
                accepted.append(result)
            else:
                irrelevant.append(sid)
        kept.extend(accepted)
        return [r for r in accepted if r.get("ok")]

    discovery.search()
    frontier = [r for r in seeds if r.get("ok")] + _hydrate_pending(budget - reserve)
    first_pass = spent
    for _ in range(hops):
        ids, urls = expand_seeds(frontier)
        known = set(discovery.candidates)
        for sid in ids:
            if sid not in seen:
                discovery.add_candidate(sid, "snowball")["score"] = 2
        fresh = [u for u in urls if u not in looked_up][:MAX_REVERSE_URLS]
        looked_up.update(fresh)
        discovery.reverse_lookup(fresh)
        frontier = _hydrate_pending(budget, {s for s in ids if s not in seen} | (set(discovery.candidates) - known))
        if not frontier:
            break

    results = seeds + kept
    unhydrated = discovery.ranked(seen)
    found_by = {
        sid: sorted(discovery.candidates[sid]["channels"]) or [discovery.candidates[sid]["via"]]
        for sid in (result_status_id(r) for r in results)
        if sid in discovery.candidates
    }
    context = sorted(discovery.context.values(), key=lambda h: (not h["status_ids"], h["url"]))
    report = {
        "results": results,
        "coverage": discovery.coverage(),
        "context_hits": context[:MAX_CONTEXT_HITS],
        "discovery": {
            "candidates": len(discovery.candidates),
            "hydrated": spent,
            "hydrated_search": first_pass,
            "hydrated_snowball": spent - first_pass,
            "kept": len(kept),
            "context_hits_total": len(context),
            "found_by": found_by,
            "filtered_irrelevant": irrelevant,
            "unhydrated": unhydrated,
        },
    }
    report["blind_spots"] = blind_spots(discovery, report)
    return report


def off_x_visibility(found_by: Mapping[str, Sequence[str]]) -> Optional[Dict[str, Any]]:
    """Share of keyed-channel posts that zero-key channels also reached."""
    keyed = [chs for chs in found_by.values() if any(c in KEYED_ENV for c in chs)]
    if not keyed:
        return None
    also = sum(1 for chs in keyed if any(c in ZERO_KEY_CHANNELS for c in chs))
    return {"keyed_hits": len(keyed), "also_zero_key": also, "rate": round(also / len(keyed), 3)}


def blind_spots(discovery: Discovery, report: Mapping[str, Any]) -> List[Dict[str, str]]:
    """What this run could not see, stated as {code, detail}."""
    spots: List[Tuple[str, str]] = []
    coverage = report["coverage"]
    keyed_ok = [c for c in KEYED_ENV if coverage.get(c, {}).get("status") == "ok"]
    if not keyed_ok:
        reach = (
            "SearXNG searched X through its own upstream engines only; counts are a lower bound."
            if coverage.get("searxng", {}).get("status") == "ok"
            else "no channel that indexes X directly ran; counts are a lower bound."
        )
        spots.append(("unkeyed_bound", f"No keyed search channel succeeded: {reach}"))
    else:
        visibility = off_x_visibility(report["discovery"]["found_by"])
        if visibility:
            spots.append(("off_x_visibility", (
                f"{visibility['also_zero_key']} of {visibility['keyed_hits']} posts found by keyed channels "
                f"were also reachable zero-key (rate {visibility['rate']})."
            )))
    spots.append(("replies_and_quotes", "Public endpoints cannot list all replies or quote-posts of a post."))
    if coverage.get("github_issues", {}).get("requests"):
        spots.append(("github_comments_unread", (
            "github_issues reads issue and PR titles and bodies only; links posted in comments are missed."
        )))
    for name, entry in coverage.items():
        if entry["status"] != "ok":
            spots.append((f"channel_{entry['status']}", f"{name}: {entry.get('reason', '')}"))
    idle = [var for name, var in KEYED_ENV.items() if name not in coverage]
    if idle:
        spots.append(("keyed_channels_not_requested", "Add --channels auto,keyed with any of: " + ", ".join(idle)))
    if "wayback_cdx" not in coverage:
        spots.append(("wayback_off", "wayback_cdx is opt-in and was not queried."))
    info = report["discovery"]
    if info["unhydrated"]:
        spots.append(("hydration_budget", f"{len(info['unhydrated'])} candidates were not hydrated (--max-hydrate)."))
    if info["filtered_irrelevant"]:
        spots.append(("relevance_filter", (
            f"{len(info['filtered_irrelevant'])} hydrated posts did not match the query terms and were dropped."
        )))
    failed = sum(1 for r in report["results"] if not r.get("ok"))
    if failed:
        spots.append(("hydration_failed", f"{failed} posts could not be read."))
    return [{"code": code, "detail": detail} for code, detail in spots]
