"""Data-type heuristics for the portable sas-schema bundle."""

import re
from typing import Any, Optional

import pandas as pd

from .date_analyzer import DateFormatAnalyzer


class DataTypeAnalyzer:
    """Infer SAS character vs numeric types from metadata and data samples."""

    def __init__(self, date_analyzer: Optional[DateFormatAnalyzer] = None):
        self.date_analyzer = date_analyzer or DateFormatAnalyzer()

    def get_sas_data_type(self, col_name: str, df: pd.DataFrame, meta: Any, debug: bool = False) -> str:
        type_evidence = {}

        if re.search(r"(DTC$|DATE$)", col_name, re.IGNORECASE):
            type_evidence["name_pattern"] = "character"

        if hasattr(meta, "column_types") and isinstance(meta.column_types, dict):
            col_type = meta.column_types.get(col_name)
            if col_type:
                type_evidence["column_types"] = "character" if col_type == "string" else "numeric"

        if hasattr(meta, "readstat_variable_types") and isinstance(meta.readstat_variable_types, dict):
            var_type = meta.readstat_variable_types.get(col_name)
            if var_type:
                type_evidence["readstat_variable_types"] = "character" if var_type == "string" else "numeric"

        col_format = getattr(meta, "formats", {}).get(col_name, "")
        if col_format:
            if col_format.startswith("$"):
                type_evidence["format"] = "character"
            elif any(pattern in col_format.upper() for pattern in ["DATE", "DATETIME", "TIME"]):
                type_evidence["format"] = "numeric"
            elif any(pattern in col_format.upper() for pattern in ["F", "E", "COMMA", "DOLLAR", "PERCENT"]):
                type_evidence["format"] = "numeric"

        if hasattr(meta, "variable_value_labels") and isinstance(meta.variable_value_labels, dict):
            if col_name in meta.variable_value_labels:
                type_evidence["variable_value_labels"] = "numeric"

        sample = df[col_name].dropna().head(20)
        if len(sample) > 0:
            try:
                sample.astype(float)
                type_evidence["data_numeric_castable"] = "numeric"
            except Exception:
                type_evidence["data_numeric_castable"] = "character"

            if self.date_analyzer.has_date_pattern_evidence(col_name, df[col_name]):
                type_evidence["date_patterns"] = "character"

        type_evidence["pandas_dtype"] = "numeric" if pd.api.types.is_numeric_dtype(df[col_name]) else "character"

        if debug:
            print(f"Type evidence for {col_name}: {type_evidence}")

        if "column_types" in type_evidence:
            return type_evidence["column_types"]
        if "readstat_variable_types" in type_evidence:
            return type_evidence["readstat_variable_types"]
        if "format" in type_evidence:
            return type_evidence["format"]
        if "name_pattern" in type_evidence and type_evidence["name_pattern"] == "character":
            if "date_patterns" in type_evidence:
                return type_evidence["date_patterns"]
            return "character"
        if "date_patterns" in type_evidence:
            return type_evidence["date_patterns"]
        return type_evidence["pandas_dtype"]
