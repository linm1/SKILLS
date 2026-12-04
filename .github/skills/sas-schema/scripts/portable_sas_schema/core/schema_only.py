"""Strip subject-level aggregates from analyzer results (schema-only mode)."""

import os
from typing import Any, Dict

_DROPPED_FILE_KEYS = ("row_count",)
_DROPPED_COLUMN_KEYS = ("unique_count", "code_list", "date_format_analysis")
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


def _schema_only_column(column: Dict[str, Any]) -> Dict[str, Any]:
    result = {key: value for key, value in column.items() if key not in _DROPPED_COLUMN_KEYS}
    if "code_list" in column:
        result["has_code_list"] = True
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
