import copy
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "scripts"))

from portable_sas_schema.core.schema_only import to_schema_only


FORBIDDEN_TEXT = (
    "row_count",
    "unique_count",
    "code_list",
    "match_count",
    "match_percentage",
    "partial_date_analysis",
    "total_non_empty",
)


def _file_result() -> dict:
    return {
        "success": True,
        "file_path": "data/dm.sas7bdat",
        "row_count": 3,
        "column_count": 2,
        "file_label": "Demographics",
        "used_encoding": None,
        "columns": [
            {
                "name": "USUBJID",
                "label": "Unique Subject Identifier",
                "unique_count": 3,
                "sas_data_type": "character",
                "code_list": {"S-001": 1, "S-002": 1, "S-003": 1},
            },
            {
                "name": "BRTHDTC",
                "label": "Date of Birth",
                "unique_count": 3,
                "sas_data_type": "character",
                "date_format_analysis": {
                    "formats": [
                        {
                            "format": "YYYY-MM-DD",
                            "match_count": 2,
                            "match_percentage": 66.67,
                            "separator": "-",
                        },
                        {
                            "format": "YYYY-MM",
                            "match_count": 1,
                            "match_percentage": 33.33,
                            "separator": "-",
                            "partial_date_analysis": {"missing_day_pct": 100.0},
                            "has_partial_dates": True,
                        },
                    ],
                    "total_non_empty": 3,
                    "is_date": True,
                },
            },
        ],
    }


def _expected_file_result() -> dict:
    return {
        "success": True,
        "file_path": "dm.sas7bdat",
        "column_count": 2,
        "file_label": "Demographics",
        "used_encoding": None,
        "columns": [
            {
                "name": "USUBJID",
                "label": "Unique Subject Identifier",
                "sas_data_type": "character",
                "code_list_excluded": "identifier",
            },
            {
                "name": "BRTHDTC",
                "label": "Date of Birth",
                "sas_data_type": "character",
                "date_format_analysis": {
                    "formats": [
                        {"format": "YYYY-MM-DD", "separator": "-"},
                        {"format": "YYYY-MM", "separator": "-", "has_partial_dates": True},
                    ],
                    "is_date": True,
                },
            },
        ],
        "schema_only": True,
    }


def test_single_file_result_is_stripped_to_schema():
    assert to_schema_only(_file_result()) == _expected_file_result()


def test_input_is_not_mutated():
    original = _file_result()
    snapshot = copy.deepcopy(original)

    to_schema_only(original)

    assert original == snapshot


def test_folder_result_strips_each_entry():
    failed = {"success": False, "error": "File not found", "file_path": "data/ae.sas7bdat"}
    folder = {
        "success": True,
        "folder_path": "data",
        "successful_analyses": 1,
        "failed_analyses": 1,
        "results": [_file_result(), failed],
    }

    assert to_schema_only(folder) == {
        "success": True,
        "folder_path": "data",
        "successful_analyses": 1,
        "failed_analyses": 1,
        "results": [
            _expected_file_result(),
            {
                "success": False,
                "error": "analysis failed; details withheld in schema-only mode",
                "file_path": "ae.sas7bdat",
                "schema_only": True,
            },
        ],
        "schema_only": True,
    }


def test_serialized_output_contains_no_subject_level_aggregates():
    text = json.dumps(to_schema_only(_file_result()))

    assert "S-001" not in text
    for forbidden in FORBIDDEN_TEXT:
        assert f'"{forbidden}"' not in text


def test_withholds_error_text_and_directories():
    failed = {
        "success": False,
        "error": "'utf-8' codec can't decode byte in value 'S-001 JONES'",
        "file_path": "/studies/site042/S-001/ae.sas7bdat",
    }

    assert to_schema_only(failed) == {
        "success": False,
        "error": "analysis failed; details withheld in schema-only mode",
        "file_path": "ae.sas7bdat",
        "schema_only": True,
    }
