"""Strip subject-level aggregates from analyzer results (schema-only mode)."""

import os
from typing import Any, Dict

from .codelist_rules import REASONS, ids_look_like_codes, name_reason, term_sort_key

_DROPPED_FILE_KEYS = ("row_count",)
_DROPPED_COLUMN_KEYS = ("unique_count", "code_list", "missing_count", "date_format_analysis")
_KEPT_FORMAT_KEYS = ("format", "separator", "has_time", "has_partial_dates")
_WITHHELD_ERROR = "analysis failed; details withheld in schema-only mode"


def _schema_only_date_analysis(analysis: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "formats": [
            {key: fmt[key] for key in _KEPT_FORMAT_KEYS if key in fmt}
            for fmt in analysis.get("formats", [])
        ],
        "is_date": analysis.get("is_date", False),
    }


def _schema_only_code_list(name: str, code_list: Dict[str, Any]) -> Dict[str, Any]:
    # Defense in depth: re-check name and term shape before any term leaves.
    terms = [str(term) for term in code_list]
    reason = name_reason(name) or ("id_like_values" if ids_look_like_codes(terms) else None)
    if reason:
        return {"code_list_excluded": reason}
    return {"has_code_list": True, "code_list_terms": sorted(terms, key=term_sort_key)}


def _schema_only_column(column: Dict[str, Any]) -> Dict[str, Any]:
    result = {key: value for key, value in column.items() if key not in _DROPPED_COLUMN_KEYS}
    result.pop("code_list_coverage_pct", None)
    result.pop("code_list_excluded", None)
    if "code_list" in column:
        result.update(_schema_only_code_list(str(column.get("name", "")), column["code_list"]))
        if "code_list_terms" in result and "code_list_coverage_pct" in column:
            result["code_list_coverage_pct"] = column["code_list_coverage_pct"]
    elif column.get("code_list_excluded") in REASONS:
        result["code_list_excluded"] = column["code_list_excluded"]
    if "date_format_analysis" in column:
        result["date_format_analysis"] = _schema_only_date_analysis(column["date_format_analysis"])
    return result


def to_schema_only(result: Dict[str, Any]) -> Dict[str, Any]:
    """Return a new result without row counts, value frequencies or match statistics."""
    stripped = {key: value for key, value in result.items() if key not in _DROPPED_FILE_KEYS}
    if "file_path" in result:
        stripped["file_path"] = os.path.basename(str(result["file_path"]))
    if "error" in result:
        stripped["error"] = _WITHHELD_ERROR
    if "columns" in result:
        stripped["columns"] = [_schema_only_column(column) for column in result["columns"]]
    if "results" in result:
        stripped["results"] = [to_schema_only(entry) for entry in result["results"]]
    stripped["schema_only"] = True
    return stripped
