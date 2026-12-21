"""Deterministic rules for which columns may carry a code list.

A code list holds the unique terms of a categorical column. It must never hold
identifiers (subject, site, investigator), results or dates. Names are matched
case-insensitively; CDISC `--` means any two-letter domain prefix.
"""

import datetime
import re
from typing import Any, Dict, Iterable, Optional, Sequence, Tuple

import pandas as pd

from .date_analyzer import DateFormatAnalyzer

MIN_TERMS = 10
REASONS = (
    "identifier",
    "id_like_values",
    "quasi_identifier_country",
    "date_time",
    "result",
    "free_text",
    "numeric_measurement",
    "all_missing",
    "above_threshold",
)

_CATEGORICAL_SUFFIXES = (
    "TESTCD|TEST|CAT|SCAT|SEV|SER|OUT|REL|ACN|STAT|REASND|NRIND|SPEC|LOC|LAT|METHOD|POS|FAST|BLFL|"
    "PRESP|OCCUR|TPT|TPTNUM|DECOD|BODSYS|CLSIG|ORRESU|STRESU"
)
_EXACT = re.compile(
    r"^(?:[A-Z]{2}(?:%s)|VISIT|VISITNUM|EPOCH|ARMCD|ARM|ACTARMCD|ACTARM|SEX|RACE|ETHNIC|DOMAIN|"
    r"PARAMCD|PARAM|AVISIT|TRTP|TRTA|AGEU)$" % _CATEGORICAL_SUFFIXES,
    re.IGNORECASE,
)
# loose raw names; every other "_" part must still pass the exclusion rules (VISIT_ID, SITE_ARM, VISIT_NOTE)
_LOOSE = re.compile(r"^(?:\w*FL|\w*UNITS?|(?:\w+_)?(?:VISIT|ARM)(?:_\w+)?)$", re.IGNORECASE)
_LOOSE_FREE_PARTS = {"VISIT", "ARM", "NUM", "NO", "N", "NUMBER", "CD", "CODE"}
_IDENTIFIER = re.compile(
    r"^(?:USUBJID|SUBJID|SUBJ\w*|PATIENT\w*|PATNO|PTNO|PT|SITE\w*|CENT(?:RE|ER)\w*|INVID|INV\w*|STUDYID|"
    r"[A-Z]{2}(?:SPID|REFID|GRPID|LNKID|LNKGRP|SEQ)|SCR(?:NUM|NO)|SCREEN\w*NO|RAND(?:NO|NUM)|RAND\w*ID|"
    r"ID\w*|\w*ID|\w*NO|\w*NUM|\w*NUMBER)$",
    re.IGNORECASE,
)
_DATE_NAME = re.compile(r"(?:DTC|DTM|DT|TM|DY|DUR|DATE|TIME)$", re.IGNORECASE)
_ID_LABEL = re.compile(
    r"\b(?:subject|patient|participant|site|cent(?:er|re)|investigator|screening|randomi[sz]ation|"
    r"sponsor|study|protocol|trial)\b.*"
    r"\b(?:id|identifier|number|no|code|initials|name)\b",
    re.IGNORECASE,
)
# date or clock fragments in any common layout: 2024-01-15, 01/16/2024, 15.01.2024, 08:30
_DATE_TIME_SHAPE = r"\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}|\b\d{1,2}:\d{2}"
_DATE_FORMAT = re.compile(
    r"^(?:DATE|DATETIME|TIME|E8601|YYMMDD|MMDDYY|DDMMYY|IS8601|MONYY|YYMON)", re.IGNORECASE
)
_RESULT = re.compile(
    r"^(?:[A-Z]{2}(?:ORRES|STRESC|STRESN)|AVAL|AVALC|BASE|CHG|PCHG|\w*ORRES|\w*RESULT|\w*VALUE|\w*READING|\w*MEASURE\w*|\w*FINDING)$", re.IGNORECASE
)
_FREE_TEXT = re.compile(
    r"^(?:[A-Z]{2}(?:TERM|MODIFY|COVAL)|COVAL\d*|COMMENT\w*|\w*CMT|\w*COM|\w*SP|\w*SPECIFY|\w*OTH|\w*OTHER|\w*NOTE\w*|\w*REMARK\w*|\w*TEXT)$",
    re.IGNORECASE,
)
_CODED_NUMERIC = re.compile(
    r"^(?:VISITNUM|[A-Z]{2}TPTNUM|AVISITN|PARAMN|TRTPN|TRTAN|SEXN|RACEN|ETHNICN|ARMN)$", re.IGNORECASE
)
# preferred order; investigators are never counted as sites
_SITE_COLUMNS = (
    re.compile(r"^SITE(?:ID|NO|NUM)?$", re.IGNORECASE),
    # an id-like suffix, so SITE_STATUS (OPEN/CLOSED) is never counted as sites
    re.compile(r"^(?:(?:SITE|CENT(?:RE|ER))\w*(?:ID|NO|NUM|NUMBER|CODE|CD|NAME)|CENT(?:RE|ER))$", re.IGNORECASE),
)
# a digit run of 2+ in a value without spaces: S01, 1001, 001-002, ABC-01-0003
_CODE_SHAPE = r"^\S*\d{2}\S*$"
_DECIMAL = r"^\s*[-+]?\d*\.\d+\s*[A-Za-z%/^°]{0,8}\s*$"
_DECIMAL_SHARE = 0.7
_ID_LIKE_SHARE = 0.8
_ONE_PER_ROW = 0.9
_ONE_PER_ROW_MIN_N = 10
_MAX_DATE_PROBES = 2000  # first N distinct values, never a random sample
_date_analyzer = DateFormatAnalyzer()


def is_exact_name(name: str) -> bool:
    return bool(_EXACT.match(name.strip()))


def is_allowed_name(name: str) -> bool:
    name = name.strip()
    return is_exact_name(name) or (bool(_LOOSE.match(name)) and _loose_part_reason(name) is None)


def _loose_part_reason(name: str) -> Optional[str]:
    for part in name.upper().split("_"):
        if part and part not in _LOOSE_FREE_PARTS:
            reason = _excluded_name_reason(part)
            if reason:
                return reason
    return None


def name_reason(name: str) -> Optional[str]:
    """Reason a column name alone rules out a code list, else None."""
    name = name.strip()
    if is_exact_name(name):
        return None
    if _LOOSE.match(name):
        return _loose_part_reason(name)
    return _excluded_name_reason(name)


def _excluded_name_reason(name: str) -> Optional[str]:
    if _IDENTIFIER.match(name):
        return "identifier"
    if _DATE_NAME.search(name):
        return "date_time"
    if _RESULT.match(name):
        return "result"
    if _FREE_TEXT.match(name):
        return "free_text"
    return None


def ids_look_like_codes(values: Iterable[Any]) -> bool:
    """True when most (>=80%) of the distinct values have an identifier shape."""
    series = pd.Series(list(set(str(v).strip() for v in values)), dtype=object)
    return len(series) > 0 and bool(series.str.match(_CODE_SHAPE).mean() >= _ID_LIKE_SHARE)


def find_site_column(names: Sequence[str]) -> Optional[str]:
    for pattern in _SITE_COLUMNS:
        for name in names:
            if pattern.match(str(name).strip()):
                return name
    return None


def terms_look_like_dates(values: Iterable[Any]) -> bool:
    series = pd.Series(list(set(str(v).strip() for v in values)), dtype=object)
    return bool(series.str.contains(_DATE_TIME_SHAPE).any())  # one date term is already a leak


def label_says_identifier(label: Optional[str]) -> bool:
    return bool(label) and bool(_ID_LABEL.search(str(label)))


def terms_look_like_results(values: Iterable[Any]) -> bool:
    """True when most (>=70%) distinct values are decimal numbers, e.g. 36.5."""
    series = pd.Series(list(set(str(v).strip() for v in values)), dtype=object)
    return len(series) > 0 and bool(series.str.match(_DECIMAL).mean() >= _DECIMAL_SHARE)


def _holds_temporal_values(series: pd.Series, values: pd.Series) -> bool:
    if pd.api.types.is_datetime64_any_dtype(series) or pd.api.types.is_timedelta64_dtype(series):
        return True
    return any(isinstance(v, (datetime.date, datetime.time)) for v in values.head(50))


def non_missing(series: pd.Series) -> pd.Series:
    """Drop NaN/None and, for character columns, blank strings."""
    values = series.dropna()
    if not pd.api.types.is_numeric_dtype(values):
        values = values[values.astype(str).str.strip() != ""]
    return values


def term_text(value: Any) -> str:
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def term_sort_key(term: str) -> Tuple[int, float, str]:
    try:
        return (0, float(term), term)
    except ValueError:
        return (1, 0.0, term)


def _blank_to_na(series: pd.Series) -> pd.Series:
    return series.where(series.astype(str).str.strip() != "")


def _country_identifies_site(series: pd.Series, site_series: Optional[pd.Series]) -> bool:
    """True unless every country maps to 2+ distinct real (non-blank) sites."""
    if site_series is None:
        return True
    pairs = pd.DataFrame({"country": _blank_to_na(series), "site": _blank_to_na(site_series)})
    pairs = pairs[pairs["country"].notna()]
    return pairs.empty or bool((pairs.groupby("country")["site"].nunique() < 2).any())


def _is_coded_numeric(name: str, allowed: bool, has_value_labels: bool, all_names: Optional[Iterable[str]]) -> bool:
    if allowed or has_value_labels or _CODED_NUMERIC.match(name):
        return True
    names = set(str(n).upper() for n in (all_names if all_names is not None else ()))
    twin = name.upper()[:-1]
    return name.upper().endswith("N") and twin in names and is_allowed_name(twin)  # PAINN+PAIN is a score


def classify(
    name: str,
    series: pd.Series,
    label: Optional[str] = None,
    sas_format: Optional[str] = None,
    site_series: Optional[pd.Series] = None,
    all_names: Optional[Iterable[str]] = None,
    has_value_labels: bool = False,
) -> Optional[str]:
    """Return None when the column may have a code list, else a reason code."""
    name = name.strip()
    allowed = is_allowed_name(name)
    by_name = name_reason(name)  # identifier, date_time, result, free_text by name
    if by_name:
        return by_name
    if not is_exact_name(name) and label_says_identifier(label):
        return "identifier"

    values = non_missing(series)
    is_numeric = pd.api.types.is_numeric_dtype(series)
    distinct = pd.Series(pd.unique(values.astype(str).str.strip()), dtype=object) if not is_numeric else None
    has_values = distinct is not None and len(distinct) > 0

    # date shape first so ISO dates are reported as dates, not as id-like codes
    if is_numeric and sas_format and _DATE_FORMAT.match(sas_format.strip()):
        return "date_time"
    if _holds_temporal_values(series, values):
        return "date_time"
    if has_values:
        probes = distinct.head(_MAX_DATE_PROBES)
        if _date_analyzer.analyze_date_series(probes).get("is_date", False):
            return "date_time"
        if terms_look_like_dates(probes):
            return "date_time"

    if has_values:
        n = len(values)
        if n > _ONE_PER_ROW_MIN_N and len(distinct) / n > _ONE_PER_ROW:
            return "id_like_values"
        if not allowed and ids_look_like_codes(distinct):
            return "id_like_values"

    if has_values and not is_exact_name(name) and terms_look_like_results(distinct):  # VISIT_TEMP 36.5
        return "result"

    if name.upper() == "COUNTRY" and _country_identifies_site(series, site_series):
        return "quasi_identifier_country"

    if has_values and not allowed:
        words = distinct.str.split().str.len()
        if distinct.str.len().median() > 40 or (words >= 8).mean() > 0.5:
            return "free_text"

    if is_numeric and not _is_coded_numeric(name, allowed, has_value_labels, all_names):
        return "numeric_measurement"
    return None


def code_list_fields(
    name: str,
    series: pd.Series,
    threshold: float,
    row_count: int,
    **context: Any,
) -> Dict[str, Any]:
    """Per-column output keys: a code list with coverage, or the exclusion reason."""
    values = non_missing(series)
    n = len(values)
    if n == 0:
        return {"code_list_excluded": "all_missing"}
    reason = classify(name, series, **context)
    if reason:
        return {"code_list_excluded": reason}
    counts = values.value_counts()
    # small epsilon keeps "at or below" true for float products like 0.05 * 600
    if len(counts) > max(threshold * n, MIN_TERMS) + 1e-9:
        return {"code_list_excluded": "above_threshold"}
    items = sorted(((term_text(k), int(v)) for k, v in counts.items()), key=lambda kv: term_sort_key(kv[0]))
    return {
        "code_list": dict(items),
        "code_list_coverage_pct": round(n / row_count * 100, 1),
        "missing_count": row_count - n,
    }
