#!/usr/bin/env python3
"""Offline, order-invariant provenance ledger for numeric claims in hydrated X posts.

Pure functions only: no network, no filesystem. The ledger can say who asserted a
number and whether anyone independent repeated it with their own artifact. It
cannot say whether the number is true, so it never goes above tier T3.
"""

from __future__ import annotations

import re
import urllib.parse
from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Set, Tuple

from xpf_discover import STATUS_URL_RE

TIER_UNATTRIBUTED = "T0"        # no occurrence has an established speaker role
TIER_ASSERTED = "T1"            # asserted or echoed; no artifact from the claimant, no independent source
TIER_BACKED = "T2"              # claimant links its own or the subject's artifact, or an independent source repeats it
TIER_INDEPENDENT_ARTIFACT = "T3"  # an independent source links an artifact that source owns

FIRST_PARTY = "first_party"
AFFILIATED = "affiliated"
ADJACENT = "adjacent"
THIRD_PARTY = "third_party"
UNKNOWN = "unknown"
INSIDER_ROLES = (FIRST_PARTY, AFFILIATED)

SHINGLE_SIZE = 5
ECHO_JACCARD = 0.8
CONTEXT_CHARS = 60
# Words too generic to show that two posts measure the same thing.
CONTEXT_STOPWORDS = frozenset("""
    about after again all also and any are around back been before being better but can did does down even ever
    every faster for from get got had has have here his her how improvement improved its just less like made make
    makes more most much new not now off one only our out over per really slower some speedup still than thank
    thanks that the their them then there these they this those times too under use used using very was way were
    what when where which while who why will with worse wow you your
""".split())
SHARED_HOSTS = frozenset({
    "github.com", "gist.github.com", "gitlab.com", "x.com", "twitter.com", "linkedin.com",
    "medium.com", "youtube.com", "huggingface.co", "substack.com", "linktr.ee", "npmjs.com", "pypi.org",
})

_NUM = r"(?:\d+(?:,\d{3})+|\d+)(?:\.\d+)?"
_CLAIM_RE = re.compile(
    rf"(?<![\w.,])(?:(?P<money>[+\-−]?[$€£]\s?{_NUM}(?:\s?[kKMB](?![A-Za-z]))?)"
    rf"|[+\-−]?[~≈]?(?:(?P<low>{_NUM})[-–])?(?P<num>{_NUM})(?:"
    r"(?P<mult>\s?[x×](?![A-Za-z0-9])|[\s-]times\b)"
    r"|(?P<pct>\s?%|\s?percent\b)"
    r"|\s?(?P<unit>(?:ms|µs|ns|secs?|seconds?|mins?|minutes?|hours?|hrs?|days?|[KMGT]i?B|[kmg]b|"
    r"fps|qps|rps|tokens?|lines?|stars?|users?|downloads?|requests?|files?|calls?|tests?|bugs?|points?|k|K|M|s)\b)))"
)
_AVERAGE_RE = re.compile(rf"\b(?:avg|average|median|mean)(?:\s+of)?\s+(?P<num>{_NUM})(?![\w%×]|[.,]\d|\s?(?:x|%|ms)\b)", re.I)
_MASK_RE = re.compile(r"https?://\S+|[@#]\w+")
_REPOST_RE = re.compile(r"^RT @(\w{1,15}):")
_UNIT_NAMES = {
    "sec": "s", "secs": "s", "second": "s", "seconds": "s", "min": "min", "mins": "min", "minute": "min",
    "minutes": "min", "hour": "h", "hours": "h", "hr": "h", "hrs": "h", "day": "day", "days": "day",
}
_SCALE = {"k": 1e3, "K": 1e3, "M": 1e6, "B": 1e9}


@dataclass(frozen=True)
class Claim:
    start: int
    end: int
    verbatim: str
    value: float
    unit: str
    range_low: Optional[float] = None  # "5-10%" is one claim: value is the upper end, this the lower

    @property
    def key(self) -> str:
        return f"{self.value:.12g}{self.unit}"

    @property
    def magnitude_key(self) -> str:
        """Sign-blind key, so a bare "74%" still counts as repeating the subject's "-74%"."""
        return f"{abs(self.value):.12g}{self.unit}"


@dataclass(frozen=True)
class Post:
    status_id: str
    url: str
    handle: str
    text: str
    reply_to: Optional[str]
    reply_known: bool
    quoted_id: Optional[str]
    links: Tuple[str, ...]
    truncated: bool
    primary: bool  # hydrated in its own right, not only embedded inside another result
    texts: Tuple[str, ...]  # every distinct body seen for this post
    was_standalone: bool  # primary: standalone in direct copies + meta; embedded-only: standalone in any copy


@dataclass(frozen=True)
class Subjects:
    ids: frozenset
    handles: frozenset
    keys: frozenset
    owners: frozenset
    unresolved: Tuple[str, ...]

    @property
    def resolved(self) -> bool:
        return bool(self.ids) and not self.unresolved


def _number(raw: str) -> float:
    return float(raw.replace(",", ""))


def extract_claims(text: str) -> List[Claim]:
    """Numeric claims with exact offsets: text[claim.start:claim.end] == claim.verbatim."""
    masked = _MASK_RE.sub(lambda m: " " * len(m.group(0)), text)
    found: List[Claim] = []

    def _add(start: int, end: int, value: float, unit: str, low: Optional[float] = None) -> None:
        if not any(start < c.end and c.start < end for c in found):
            found.append(Claim(start, end, text[start:end], value, unit, low))

    for m in _CLAIM_RE.finditer(masked):
        sign = -1 if m.group(0).startswith(("-", "−")) else 1
        if m.group("money"):
            money = m.group("money").lstrip("+-−")
            scale = _SCALE.get(money[-1], _SCALE["M"] if money[-1] == "m" else 1)
            _add(m.start(), m.end(), sign * _number(re.search(_NUM, money).group(0)) * scale, money[0])
            continue
        start, value, low, factor = m.start(), sign * _number(m.group("num")), None, 1.0
        if m.group("low"):
            if _number(m.group("low")) <= _number(m.group("num")):
                low = sign * _number(m.group("low"))
            else:  # "2024-50%" is not a range; keep the number that carries the unit
                start, value = m.start("num"), _number(m.group("num"))
        unit = m.group("unit") or ""
        if m.group("mult"):
            unit = "x"
        elif m.group("pct"):
            unit = "%"
        elif unit in ("k", "K", "M"):
            factor, unit = _SCALE[unit], "count"
        elif unit == "s" and re.fullmatch(r"(?:19|20)\d\d", m.group("num")):
            continue  # a decade such as "1990s"
        else:
            unit = _UNIT_NAMES.get(unit.lower(), unit.lower())
            if len(unit) > 3 and unit.endswith("s"):
                unit = unit[:-1]
        _add(start, m.end(), value * factor, unit, None if low is None else low * factor)
    for m in _AVERAGE_RE.finditer(masked):
        _add(m.start("num"), m.end("num"), _number(m.group("num")), "avg")
    return sorted(found, key=lambda c: c.start)


def _context_tokens(text: str, claim: Claim) -> frozenset:
    """Content words within CONTEXT_CHARS of a claim, leaving out the claim itself and other numbers."""
    masked = _MASK_RE.sub(lambda m: " " * len(m.group(0)), text)
    low, high = claim.start - CONTEXT_CHARS, claim.end + CONTEXT_CHARS
    return frozenset(
        m.group(0).lower() for m in re.finditer(r"\w+", masked)
        if m.end() > low and m.start() < high and (m.end() <= claim.start or m.start() >= claim.end)
        and len(m.group(0)) >= 3 and not m.group(0)[0].isdigit()
    ) - CONTEXT_STOPWORDS


def _url_key(url: str) -> Optional[str]:
    """Identity of a website: the host, or host plus owner path on shared hosts."""
    if not url:
        return None
    parsed = urllib.parse.urlsplit(url if "//" in url else "https://" + url)
    host = (parsed.hostname or "").lower().removeprefix("www.")
    if "." not in host:
        return None
    if host not in SHARED_HOSTS:
        return host
    segments = [s for s in parsed.path.lower().split("/") if s]
    if not segments:
        return None
    take = 2 if segments[0] in ("project", "package", "in", "c") else 1
    return "/".join([host, *segments[:take]])


def classify_artifact(url: str) -> Optional[Dict[str, Optional[str]]]:
    parsed = urllib.parse.urlsplit(url)
    host = (parsed.hostname or "").lower().removeprefix("www.")
    parts = [p for p in parsed.path.split("/") if p]
    kind, owner, size = None, None, 0
    if host == "gist.github.com" and len(parts) >= 2:
        kind, owner, size = "gist", parts[0], 2
    elif host == "github.com" and len(parts) >= 2:
        sub = parts[2] if len(parts) > 2 else ""
        kind = {"issues": "issue", "pull": "pr", "releases": "release", "commit": "commit"}.get(sub, "repo")
        owner, size = parts[0], 2
    elif host == "pypi.org" and len(parts) >= 2 and parts[0] == "project":
        kind, size = "pypi", 2
    elif host == "npmjs.com" and len(parts) >= 2 and parts[0] == "package":
        kind, size = "npm", 3 if parts[1].startswith("@") else 2
        owner = parts[1][1:] if parts[1].startswith("@") else None
    elif host == "arxiv.org" and len(parts) >= 2 and parts[0] in ("abs", "pdf"):
        return {"kind": "arxiv", "url": url, "owner": None,
                "key": "arxiv.org/" + re.sub(r"(v\d+)?(\.pdf)?$", "", parts[1])}
    elif host == "huggingface.co" and len(parts) >= 2:
        owned = parts[1:] if parts[0] in ("datasets", "spaces") else parts
        if len(owned) >= 2:
            kind, owner, size = "huggingface", owned[0], len(parts) - len(owned) + 2
    if kind is None:
        return None
    return {"kind": kind, "url": url, "owner": owner, "key": "/".join([host, *parts[:size]]).lower()}


def _str(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _post_links(post: Mapping[str, Any]) -> Tuple[str, ...]:
    links = [_str(u.get("expanded_url")) for u in post.get("urls") or [] if isinstance(u, dict)]
    card = post.get("card")
    if isinstance(card, dict):
        links.append(_str(card.get("url")))
    links.extend(re.findall(r"https?://[^\s<>()\"']+", _str(post.get("text"))))
    return tuple(sorted({link.rstrip(".,;:!?") for link in links if link}))


def _embedded(post: Mapping[str, Any]) -> Iterable[Mapping[str, Any]]:
    for nested in [*(post.get("thread_parents") or []), post.get("quoted_tweet")]:
        if isinstance(nested, dict):
            yield nested
            yield from _embedded(nested)


def _node_standalone(node: Mapping[str, Any]) -> bool:
    sid = _str(node.get("status_id"))
    if _str(node.get("in_reply_to_status_id")) or _str((node.get("quoted_tweet") or {}).get("status_id")):
        return False
    if _REPOST_RE.match(_str(node.get("text"))):
        return False
    return not any(m.group(1) != sid for link in _post_links(node) for m in STATUS_URL_RE.finditer(link))


def build_graph(results: Sequence[Mapping[str, Any]], meta: Mapping[str, Mapping[str, Any]]) -> Dict[str, Post]:
    """Merge every version of every post seen into one node per status ID."""
    versions: Dict[str, List[Tuple[bool, str, Mapping[str, Any]]]] = {}
    for result in results:
        post = result.get("post")
        if not result.get("ok") or not isinstance(post, dict):
            continue
        for primary, node in [(True, post), *((False, n) for n in _embedded(post))]:
            sid = _str(node.get("status_id"))
            if sid.isdigit():
                versions.setdefault(sid, []).append((primary, _str(result.get("backend")), node))

    graph: Dict[str, Post] = {}
    for sid, seen in versions.items():
        primary, _, best = max(seen, key=lambda v: (
            v[0], not v[2].get("is_truncated"), len(_str(v[2].get("text"))),
            _str(v[2].get("text_source")), _str(v[2].get("text")), repr(v[2].get("urls")),
        ))
        info = meta.get(sid) or {}
        replies = sorted({_str(v[2].get("in_reply_to_status_id")) for v in seen} - {""})
        quotes = sorted({_str((v[2].get("quoted_tweet") or {}).get("status_id")) for v in seen} - {""})
        reply_to = _str(info.get("reply_to")) or (replies[0] if replies else "")
        quoted_id = _str(info.get("quoted_id")) or (quotes[0] if quotes else "")
        meta_standalone = not _str(info.get("reply_to")) and not _str(info.get("quoted_id"))
        was_standalone = (
            meta_standalone and any(_node_standalone(v[2]) for v in seen if v[0])
            if primary
            else any(_node_standalone(v[2]) for v in seen)
        )
        graph[sid] = Post(
            status_id=sid,
            url=_str(best.get("url")),
            handle=_str(best.get("author_handle")) or _str(info.get("author_handle")),
            text=_str(best.get("text")),
            reply_to=reply_to or None,
            # Metadata decides when present. oEmbed carries no reply field, so its silence proves nothing.
            reply_known=bool(info.get("reply_known")) if sid in meta
            else any(p and backend != "oembed" for p, backend, _ in seen),
            quoted_id=quoted_id or None,
            links=_post_links(best),
            truncated=bool(best.get("is_truncated")),
            primary=primary,
            texts=tuple(sorted({_str(v[2].get("text")) for v in seen})),
            was_standalone=was_standalone,
        )
    return graph


def resolve_subjects(profiles: Sequence[Mapping[str, Any]], subject_urls: Sequence[str]) -> Subjects:
    """profiles: {input, handle, author_id, website}. Identity is author_id; handles are a fallback."""
    keys = {_url_key(u) for u in subject_urls} | {_url_key(_str(p.get("website"))) for p in profiles}
    owners = {_str(p.get("handle")).lower() for p in profiles}
    for url in subject_urls:
        artifact = classify_artifact(url if "//" in url else "https://" + url)
        key = _url_key(url) or ""
        owners.add((artifact or {}).get("owner") or (key.split("/")[1] if "/" in key else ""))
    return Subjects(
        ids=frozenset(_str(p.get("author_id")) for p in profiles) - {""},
        handles=frozenset(_str(p.get("handle")).lower() for p in profiles) - {""},
        keys=frozenset(keys - {None}),
        owners=frozenset(o.lower() for o in owners if o),
        unresolved=tuple(sorted(_str(p.get("input")) for p in profiles if not p.get("author_id"))),
    )


class Ledger:
    def __init__(self, graph: Mapping[str, Post], meta: Mapping[str, Mapping[str, Any]], subjects: Subjects,
                 subject_urls: Sequence[str]) -> None:
        self.graph = graph
        self.meta = meta
        self.subjects = subjects
        # Only what the caller named; artifacts under a subject's owner name are caught in artifacts().
        self.subject_artifacts: Set[str] = set()
        for url in subject_urls:
            artifact = classify_artifact(url if "//" in url else "https://" + url)
            if artifact:
                self.subject_artifacts.add(str(artifact["key"]))
        self.clusters = self._echo_clusters()

    def author_id(self, post: Post) -> str:
        return _str((self.meta.get(post.status_id) or {}).get("author_id"))

    def is_subject(self, post: Post) -> bool:
        """The subject, proven by author ID. This alone grants a speaker role."""
        return self.author_id(post) in self.subjects.ids

    def handle_only_match(self, post: Post) -> bool:
        return not self.author_id(post) and post.handle.lower() in self.subjects.handles

    def is_affiliated(self, post: Post) -> bool:
        info = self.meta.get(post.status_id) or {}
        if not info.get("profile_checked"):
            return False
        bio = _str(info.get("author_bio")).lower()
        website = _url_key(_str(info.get("author_website")))
        return (
            website in self.subjects.keys
            or any(re.search(rf"(?<![\w.-]){re.escape(k)}(?![\w-])", bio) for k in self.subjects.keys)
            or any(re.search(rf"@{re.escape(h)}\b", bio) for h in self.subjects.handles)
        )

    def is_insider(self, post: Post) -> bool:
        """Broad on purpose: used only to withhold independence, so a handle match is enough."""
        return self.is_subject(post) or self.handle_only_match(post) or self.is_affiliated(post)

    def walk(self, post: Post) -> Tuple[Optional[str], List[Post]]:
        """Follow reply links to the conversation root; root is None when it cannot be established."""
        chain: List[Post] = []
        seen = {post.status_id}
        current = post
        while current.reply_to:
            parent = self.graph.get(current.reply_to)
            if parent is None or parent.status_id in seen:
                return None, chain
            seen.add(parent.status_id)
            chain.append(parent)
            current = parent
        return (current.status_id if current.reply_known else None), chain

    def quoted_target(self, post: Post) -> Optional[str]:
        if post.quoted_id:
            return post.quoted_id
        for link in post.links:
            match = STATUS_URL_RE.match(link)
            if match and match.group(1) != post.status_id:
                return match.group(1)
        return None

    def interaction(self, post: Post) -> str:
        if _REPOST_RE.match(post.text):
            return "repost"
        root, chain = self.walk(post)
        if post.reply_to:
            if root is None:
                return UNKNOWN
            author = self.author_id(post)
            if author and all(self.author_id(p) == author for p in chain):
                return "self_thread"
            return "reply_in_subject_thread" if any(map(self.is_insider, chain)) else "reply"
        if root is None:
            return UNKNOWN
        target = self.quoted_target(post)
        if target:
            quoted = self.graph.get(target)
            return "quote_of_subject" if quoted and self.is_insider(quoted) else "quote"
        return "original"

    def role(self, post: Post) -> str:
        root, chain = self.walk(post)
        if root is None or self.handle_only_match(post):
            return UNKNOWN
        if self.is_subject(post):
            return FIRST_PARTY
        if self.author_id(post) and self.is_affiliated(post):
            return AFFILIATED
        if not self.subjects.resolved:
            return UNKNOWN
        target = self.quoted_target(post)
        quoted = self.graph.get(target) if target else None
        repost = _REPOST_RE.match(post.text)
        if (any(map(self.is_insider, chain)) or (quoted and self.is_insider(quoted))
                or (repost and repost.group(1).lower() in self.subjects.handles)):
            return ADJACENT
        # "Third party" is a negative claim: every identity involved must be known.
        known = bool(self.author_id(post)) and bool((self.meta.get(post.status_id) or {}).get("profile_checked"))
        if not known or not all(map(self.author_id, chain)) or (target and not (quoted and self.author_id(quoted))):
            return UNKNOWN
        return THIRD_PARTY

    def artifacts(self, post: Post) -> List[Dict[str, Optional[str]]]:
        out: Dict[str, Dict[str, Optional[str]]] = {}
        for link in post.links:
            artifact = classify_artifact(link)
            if artifact is None:
                continue
            owner = (artifact["owner"] or "").lower()
            if artifact["key"] in self.subject_artifacts or owner in self.subjects.owners:
                owned_by = "subject"
            else:
                owned_by = "speaker" if owner and owner == post.handle.lower() else "other"
            out[str(artifact["key"])] = {"kind": artifact["kind"], "url": link, "owner": artifact["owner"],
                                         "owned_by": owned_by}
        return [out[key] for key in sorted(out)]

    def _echo_clusters(self) -> Dict[str, str]:
        """Union posts when any two of their seen bodies overlap heavily; the cluster ID is the oldest post."""
        def _shingles(text: str) -> frozenset:
            words = re.findall(r"\w+", _MASK_RE.sub(" ", re.sub(r"^RT @\w+:", "", text)).lower())
            size = min(SHINGLE_SIZE, len(words))
            return frozenset(tuple(words[i:i + size]) for i in range(len(words) - size + 1) if size)

        # One set per body, never pooled: a pooled set grows the denominator and splits clusters.
        versions = {sid: [s for s in map(_shingles, post.texts) if s] for sid, post in self.graph.items()}
        parent = {sid: sid for sid in self.graph}

        def _find(sid: str) -> str:
            while parent[sid] != sid:
                parent[sid] = parent[parent[sid]]
                sid = parent[sid]
            return sid

        ordered = sorted(self.graph, key=int)
        for i, a in enumerate(ordered):
            for b in ordered[i + 1:]:
                if any(len(x & y) / len(x | y) >= ECHO_JACCARD for x in versions[a] for y in versions[b]):
                    low, high = sorted((_find(a), _find(b)), key=int)
                    parent[high] = low
        return {sid: _find(sid) for sid in self.graph}

    def occurrences(self) -> Dict[str, List[Dict[str, Any]]]:
        """Claim key -> every spanned occurrence, with speaker role and independence decided."""
        ordered = sorted(self.graph, key=int)
        insiders = {s for s in ordered if self.is_insider(self.graph[s])}
        contaminated = {self.clusters[s] for s in insiders}
        origin: Dict[str, int] = {}
        for sid in ordered:
            if sid in insiders:
                for claim in (c for text in self.graph[sid].texts for c in extract_claims(text)):
                    for value in (claim.value, claim.range_low):
                        if value is not None:
                            origin.setdefault(f"{abs(value):.12g}{claim.unit}", int(sid))
        out: Dict[str, List[Dict[str, Any]]] = {}
        tokens: Dict[int, frozenset] = {}
        for sid in ordered:
            post = self.graph[sid]
            claims = extract_claims(post.text)
            if not claims:
                continue
            role, interaction, artifacts = self.role(post), self.interaction(post), self.artifacts(post)
            own_artifact = any(a["owned_by"] == "speaker" for a in artifacts)
            for claim in claims:
                ends = [v for v in (claim.value, claim.range_low) if v is not None]
                repeats_subject = any(origin.get(f"{abs(v):.12g}{claim.unit}", int(sid)) < int(sid) for v in ends)
                independent = (
                    post.primary and role == THIRD_PARTY and interaction == "original"
                    and self.clusters[sid] not in contaminated
                    and (own_artifact or not repeats_subject)
                )
                occurrence = {
                    "status_id": sid,
                    "url": post.url,
                    "author_handle": post.handle,
                    "author_id": self.author_id(post) or None,
                    "speaker_role": role,
                    "interaction": interaction,
                    "root_status_id": self.walk(post)[0],
                    "echo_cluster": self.clusters[sid],
                    "independent": independent,
                    "start": claim.start,
                    "end": claim.end,
                    "verbatim": claim.verbatim,
                    "value": claim.value,
                    "unit": claim.unit,
                    **({} if claim.range_low is None else {"range_low": claim.range_low}),
                    "context": post.text[max(0, claim.start - CONTEXT_CHARS):claim.end + CONTEXT_CHARS],
                    "text_truncated": post.truncated,
                    "community_note": (self.meta.get(sid) or {}).get("community_note"),
                    "artifacts": artifacts,
                }
                tokens[id(occurrence)] = _context_tokens(post.text, claim)
                out.setdefault(claim.key, []).append(occurrence)
        for claim_key, found in out.items():
            self._require_shared_context(claim_key, found, insiders, tokens)
        return out

    def _version_common_tokens(self, post: Post, claim_key: str, fallback: frozenset) -> frozenset:
        """Content tokens common to every stored version of `post` that states `claim_key`."""
        sets: List[frozenset] = []
        for body in post.texts:
            matched = [c for c in extract_claims(body) if c.key == claim_key]
            if matched:
                words: Set[str] = set()
                for c in matched:
                    words.update(_context_tokens(body, c))
                sets.append(frozenset(words))
        if not sets:
            return fallback
        common = set(sets[0])
        for s in sets[1:]:
            common &= s
        return frozenset(common)

    def _require_shared_context(self, claim_key: str, found: List[Dict[str, Any]], insiders: Set[str],
                                tokens: Mapping[int, frozenset]) -> None:
        """Equal numbers are the same claim only when their surroundings share a content word.

        Anchors use `was_standalone` and intersect context tokens across every stored version of
        a post stating `claim_key`, so adding any reply, quote or repost (even carrying a longer
        or reply-reclassified embedded version) can only tighten or preserve the check.
        """
        primary_original = next(
            (o for o in found if self.graph[o["status_id"]].primary
             and (o["interaction"] == "original" or self.graph[o["status_id"]].was_standalone)),
            None,
        )
        primary_insiders = [
            o for o in found
            if o["status_id"] in insiders and self.graph[o["status_id"]].primary
            and self.graph[o["status_id"]].was_standalone
        ]
        embedded_insiders = [
            o for o in found
            if o["status_id"] in insiders and not self.graph[o["status_id"]].primary
            and self.graph[o["status_id"]].was_standalone
        ]
        min_primary_insider = min((int(r["status_id"]) for r in primary_insiders), default=None)
        ref_cache: Dict[str, frozenset] = {}

        def _post_tokens(occ: Dict[str, Any]) -> frozenset:
            sid = occ["status_id"]
            if sid not in ref_cache:
                ref_cache[sid] = self._version_common_tokens(self.graph[sid], claim_key, tokens[id(occ)])
            return ref_cache[sid]

        for o in found:
            if not o["independent"]:
                continue
            if primary_insiders:
                refs = list(primary_insiders) + list(embedded_insiders)
                if min_primary_insider is not None and int(o["status_id"]) < min_primary_insider and primary_original is not None:
                    refs.append(primary_original)
            else:
                refs = ([primary_original] if primary_original is not None else []) + list(embedded_insiders)
            occ_words = _post_tokens(o)
            o["independent"] = all(occ_words & _post_tokens(r) for r in refs)


def assign_tier(occurrences: Sequence[Mapping[str, Any]], independent_count: int) -> str:
    if all(o["speaker_role"] == UNKNOWN for o in occurrences):
        return TIER_UNATTRIBUTED
    if any(o["independent"] and any(a["owned_by"] == "speaker" for a in o["artifacts"]) for o in occurrences):
        return TIER_INDEPENDENT_ARTIFACT
    if independent_count or any(
        o["speaker_role"] in INSIDER_ROLES and any(a["owned_by"] != "other" for a in o["artifacts"])
        for o in occurrences
    ):
        return TIER_BACKED
    return TIER_ASSERTED


def _origin(found: List[Dict[str, Any]], graph: Mapping[str, Post]) -> Dict[str, Any]:
    """The subject's own statement if any, followed back through whatever it quotes or answers for that number."""
    by_id = {o["status_id"]: o for o in found}
    origin = next((o for o in found if o["speaker_role"] in INSIDER_ROLES), found[0])
    while True:
        post = graph[origin["status_id"]]
        earlier = [by_id[p] for p in (post.quoted_id, post.reply_to) if p in by_id and int(p) < int(post.status_id)]
        if not earlier:
            return origin
        origin = earlier[0]


def _max_matching(pairs: Iterable[Tuple[str, str]]) -> int:
    """Largest set of (author, echo cluster) pairs sharing neither: Kuhn's augmenting paths."""
    edges: Dict[str, Set[str]] = {}
    for author, cluster in pairs:
        edges.setdefault(author, set()).add(cluster)
    taken: Dict[str, str] = {}

    def _augment(author: str, visited: Set[str]) -> bool:
        for cluster in sorted(edges[author] - visited):
            visited.add(cluster)
            if cluster not in taken or _augment(taken[cluster], visited):
                taken[cluster] = author
                return True
        return False

    return sum(_augment(author, set()) for author in sorted(edges))


def _evidence(key: str, found: List[Dict[str, Any]], graph: Mapping[str, Post]) -> Dict[str, Any]:
    independent = [o for o in found if o["independent"]]
    count = _max_matching((o["author_id"], o["echo_cluster"]) for o in independent)
    origin = _origin(found, graph)
    artifacts = {a["url"]: a for o in found for a in o["artifacts"]}
    return {
        "claim": key,
        "value": found[0]["value"],
        "unit": found[0]["unit"],
        "tier": assign_tier(found, count),
        "independent_source_count": count,
        "origin_status_id": origin["status_id"],
        "origin_speaker_role": origin["speaker_role"],
        "community_notes": sorted({o["community_note"] for o in found if o["community_note"]}),
        "artifacts": [artifacts[u] for u in sorted(artifacts)],
        "occurrences": [{k: v for k, v in o.items() if k not in ("value", "unit")} for o in found],
    }


def _gap(code: str, detail: str, ids: Iterable[str] = ()) -> Dict[str, Any]:
    entry: Dict[str, Any] = {"code": code, "detail": detail}
    listed = sorted(set(ids), key=lambda s: (len(s), s))
    if listed:
        entry["status_ids"] = listed
    return entry


def _gap_ledger(ledger: Ledger, evidence: Sequence[Mapping[str, Any]],
                results: Sequence[Mapping[str, Any]]) -> List[Dict[str, Any]]:
    gaps: List[Dict[str, Any]] = []
    subjects, graph = ledger.subjects, ledger.graph
    if subjects.unresolved:
        gaps.append(_gap("subject_unresolved", "No author_id for: " + ", ".join(subjects.unresolved)
                         + ". Nobody can be classed as third party."))
    elif not subjects.ids:
        gaps.append(_gap("no_subject", "Pass --subject so speaker roles and independence can be judged."))
    checks = (
        ("root_unknown", "Conversation root not established; speaker independence is unknown.",
         [s for s, p in graph.items() if ledger.walk(p)[0] is None]),
        ("author_unknown", "Author ID or profile not read; affiliation could not be ruled out.",
         [s for s, p in graph.items()
          if not (ledger.meta.get(s) or {}).get("profile_checked") or not ledger.author_id(p)]),
        ("truncated_text", "Only part of the body was read; claims past the cut are missing.",
         [s for s, p in graph.items() if p.truncated]),
        ("hydration_failed", "These posts could not be read at all.",
         [_str(r.get("status_id")) for r in results if not r.get("ok") and r.get("status_id")]),
    )
    gaps.extend(_gap(code, detail, ids) for code, detail, ids in checks if ids)
    noted = {o["status_id"] for e in evidence for o in e["occurrences"]}
    for sid, info in sorted(ledger.meta.items()):
        if info.get("community_note") and sid in graph and sid not in noted:
            gaps.append(_gap("community_note_without_claim", str(info["community_note"]), [sid]))
    lonely = [e["claim"] for e in evidence if not e["independent_source_count"]]
    if lonely:
        gaps.append(_gap("no_independent_source", "No independent source for: " + ", ".join(lonely)))
    gaps.append(_gap("content_not_inspected", (
        "Images, video, linked pages and artifact contents were not read, and no counter-search was run."
    )))
    return gaps


def analyze(
    results: Sequence[Mapping[str, Any]],
    meta: Mapping[str, Mapping[str, Any]],
    profiles: Sequence[Mapping[str, Any]] = (),
    subject_urls: Sequence[str] = (),
    extra_gaps: Sequence[Mapping[str, Any]] = (),
) -> Dict[str, Any]:
    """Build {subjects, evidence[], gap_ledger[]} from hydrated results and per-post metadata."""
    subjects = resolve_subjects(profiles, subject_urls)
    ledger = Ledger(build_graph(results, meta), meta, subjects, subject_urls)
    evidence = [_evidence(key, found, ledger.graph) for key, found in ledger.occurrences().items()]
    evidence.sort(key=lambda e: (int(e["origin_status_id"]), e["claim"]))
    return {
        "subjects": [
            {"input": p.get("input"), "handle": p.get("handle"), "author_id": p.get("author_id")}
            for p in sorted(profiles, key=lambda p: _str(p.get("input")))
        ],
        "evidence": evidence,
        "gap_ledger": _gap_ledger(ledger, evidence, results) + [dict(g) for g in extra_gaps],
    }
