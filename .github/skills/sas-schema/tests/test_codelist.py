"""Code list selection tests. All data is synthetic and made up."""

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).parent.parent / "scripts"))

from portable_sas_schema import cli
from portable_sas_schema.core import schema_analyzer
from portable_sas_schema.core.schema_analyzer import SasSchemaAnalyzer
from portable_sas_schema.core.schema_only import to_schema_only

ROWS = 600
SITES = ["101", "102", "103", "104", "105", "106", "107", "108"]
INVESTIGATORS = ["Dr Quill", "Dr Marsh", "Dr Okoye", "Dr Lindqvist", "Dr Varga", "Dr Hale", "Dr Moreau", "Dr Tanaka"]
TESTS = [
    "ALT", "AST", "ALP", "BILI", "CREAT", "BUN", "GLUC", "HGB", "HCT", "RBC", "WBC", "PLAT", "NEUT",
    "LYM", "SODIUM", "K", "CL", "CA", "PHOS", "ALB", "PROT", "CHOL", "TRIG", "URATE", "CK",
]
UNITS = ["U/L", "g/dL", "mmol/L", "%"]
ARMS = ["Drug A 10 mg daily", "Placebo"]


def _frame() -> pd.DataFrame:
    rows = range(ROWS)
    sub = [i % 100 for i in rows]
    site = [s % 8 for s in sub]
    return pd.DataFrame(
        {
            "USUBJID": ["XYZ01-%s-%04d" % (SITES[k], s) for k, s in zip(site, sub)],
            "SUBJID": ["%d" % (1001 + s) for s in sub],
            "SITEID": [SITES[k] for k in site],
            "INVNAM": [INVESTIGATORS[k] for k in site],
            # site 108 is the only site in CAN, so CAN identifies the center
            "COUNTRY": ["CAN" if k == 7 else "USA" for k in site],
            "SEX": ["M" if s % 2 else "F" for s in sub],
            "RACE": [None if s % 10 == 0 else ["WHITE", "ASIAN", "BLACK OR AFRICAN AMERICAN", "OTHER"][s % 4] for s in sub],
            "ETHNIC": ["HISPANIC OR LATINO" if s % 5 == 0 else "NOT HISPANIC OR LATINO" for s in sub],
            "AESEV": [["MILD", "MODERATE", "SEVERE"][i % 3] for i in rows],
            "AESER": ["Y" if i % 7 == 0 else "N" for i in rows],
            "AETERM": [["Headache after dosing", "Nausea after dose", "Mild rash on left forearm"][i % 3] for i in rows],
            "AEDECOD": [["Headache", "Nausea", "Rash", "Fatigue", "Dizziness", "Cough"][i % 6] for i in rows],
            "VISIT": [["SCREENING", "WEEK 2", "WEEK 4", "WEEK 8"][(i // 25) % 4] for i in rows],
            "VISITNUM": [float(1 + (i // 25) % 4) for i in rows],
            "ARM": [ARMS[s % 2] for s in sub],
            "ARMCD": [["TRT", "PBO"][s % 2] for s in sub],
            "LBTESTCD": [TESTS[i % 25] for i in rows],
            "LBTEST": [TESTS[i % 25].capitalize() + " level" for i in rows],
            "LBNRIND": [["NORMAL", "LOW", "HIGH"][i % 3] for i in rows],
            "LBORRES": ["%.1f" % ((i * 37) % 997 / 10) for i in rows],
            "LBORRESU": [UNITS[(i % 25) % 4] for i in rows],
            "LBSTRESN": [((i * 37) % 997) / 10 for i in rows],
            "LBDTC": ["2024-%02d-%02d" % (1 + i % 12, 1 + i % 28) for i in rows],
            "LBDY": [1 + i % 90 for i in rows],
            "AGE": [20 + s % 50 for s in sub],
            "PATNO": ["%d" % (2001 + s) for s in sub],
            "CENTRE": ["C%s" % SITES[k] for k in site],
            "SCRNO": ["%d" % (3001 + s) for s in sub],
            "ASSESSED": [23000.0 + i for i in rows],
            "KEYCOL": ["K%d" % (1000 + s) for s in sub],
            "GRPX": [chr(65 + (i % 36) // 6) + chr(65 + (i % 36) % 6) for i in rows],
            "SPARSE": [["AA", "BB", "CC"][(i // 40) % 3] if i % 40 == 0 else None for i in rows],
        }
    )


def _small_frame() -> pd.DataFrame:
    """40 rows: the small-file floor of 10 terms applies."""
    rows = range(40)
    return pd.DataFrame(
        {
            "SEX": ["M", "F"] * 20,
            "CATX": ["A" + chr(65 + i % 10) for i in rows],  # 10 distinct
            "CATY": ["B" + chr(65 + i % 11) for i in rows],  # 11 distinct
        }
    )


def _analyze(df, tmp_path, monkeypatch, threshold=0.05, labels=None):
    meta = SimpleNamespace(
        column_names_to_labels=labels or {},
        file_label=None,
        column_types={c: ("string" if df[c].dtype == object else "double") for c in df.columns},
        readstat_variable_types={},
        original_variable_types={"ASSESSED": "DATE9."},
        variable_value_labels={},
    )
    monkeypatch.setattr(schema_analyzer, "_read_sas7bdat_with_fallback", lambda path: (df, meta, None))
    sas_file = tmp_path / "synthetic.sas7bdat"
    sas_file.write_bytes(b"")
    result = asyncio.run(SasSchemaAnalyzer(code_list_threshold=threshold).analyze_file(str(sas_file)))
    assert result["success"], result
    return result


def _cols(result) -> dict:
    return {c["name"]: c for c in result["columns"]}


@pytest.fixture
def result(tmp_path, monkeypatch):
    return _analyze(_frame(), tmp_path, monkeypatch)


def test_reproduces_null_bug(result):
    cols = _cols(result)
    for name in ("VISIT", "VISITNUM", "LBTESTCD", "LBNRIND", "LBORRESU"):
        assert "code_list" in cols[name], name
    assert cols["LBTESTCD"]["code_list"]["ALT"] == ROWS // 25
    assert set(cols["VISITNUM"]["code_list"]) == {"1", "2", "3", "4"}


@pytest.mark.parametrize(
    "name, reason",
    [
        ("USUBJID", "identifier"),
        ("SUBJID", "identifier"),
        ("SITEID", "identifier"),
        ("INVNAM", "identifier"),
        ("PATNO", "identifier"),
        ("CENTRE", "identifier"),
        ("SCRNO", "identifier"),
        ("COUNTRY", "quasi_identifier_country"),
        ("KEYCOL", "id_like_values"),
        ("AETERM", "free_text"),
        ("LBORRES", "result"),
        ("LBSTRESN", "result"),
        ("LBDTC", "date_time"),
        ("LBDY", "date_time"),
        ("ASSESSED", "date_time"),
        ("AGE", "numeric_measurement"),
    ],
)
def test_excluded_columns_carry_reason_and_no_values(result, name, reason):
    col = _cols(result)[name]
    assert "code_list" not in col
    assert col["code_list_excluded"] == reason


def test_categorical_columns_get_code_lists(result):
    cols = _cols(result)
    for name in ("SEX", "RACE", "ETHNIC", "AESEV", "AESER", "AEDECOD", "ARM", "ARMCD", "LBTEST", "SPARSE"):
        assert "code_list" in cols[name], name


def test_country_kept_when_every_country_has_two_sites(tmp_path, monkeypatch):
    df = _frame()
    df["COUNTRY"] = ["CAN" if s % 2 else "USA" for s in range(ROWS)]
    df["SITEID"] = [SITES[(i % 100) % 8] for i in range(ROWS)]
    assert "code_list" in _cols(_analyze(df, tmp_path, monkeypatch))["COUNTRY"]
    no_site = _cols(_analyze(df.drop(columns=["SITEID", "CENTRE", "INVNAM"]), tmp_path, monkeypatch))["COUNTRY"]
    assert no_site["code_list_excluded"] == "quasi_identifier_country"


def test_dm_with_twelve_rows_still_gets_code_lists(tmp_path, monkeypatch):
    df = pd.DataFrame(
        {
            "USUBJID": ["XYZ01-101-%04d" % (1000 + i) for i in range(12)],
            "SEX": ["M", "F"] * 6,
            "RACE": ["WHITE", "ASIAN", "OTHER"] * 4,
        }
    )
    cols = _cols(_analyze(df, tmp_path, monkeypatch))
    assert set(cols["SEX"]["code_list"]) == {"M", "F"}
    assert "code_list" in cols["RACE"]
    assert cols["USUBJID"]["code_list_excluded"] == "identifier"


def test_schema_only_emits_terms_for_categorical_columns(result):
    cols = _cols(to_schema_only(result))
    assert cols["SEX"]["code_list_terms"] == ["F", "M"]
    assert cols["VISIT"]["code_list_terms"] == ["SCREENING", "WEEK 2", "WEEK 4", "WEEK 8"]
    assert cols["VISITNUM"]["code_list_terms"] == ["1", "2", "3", "4"]
    assert sorted(cols["LBTESTCD"]["code_list_terms"]) == sorted(TESTS)
    assert sorted(cols["LBORRESU"]["code_list_terms"]) == sorted(UNITS)
    assert cols["SEX"]["has_code_list"] is True
    assert cols["SEX"]["code_list_coverage_pct"] == 100.0
    assert cols["USUBJID"]["code_list_excluded"] == "identifier"
    assert "code_list_terms" not in cols["USUBJID"]


def _forbidden_values() -> set:
    df = _frame()
    out = set()
    for name in ("USUBJID", "SUBJID", "SITEID", "INVNAM", "PATNO", "CENTRE", "SCRNO", "KEYCOL", "LBORRES", "LBDTC", "AETERM"):
        out.update(df[name].astype(str))
    return out


@pytest.mark.parametrize("schema_only", [False, True])
def test_no_identifier_result_or_date_value_leaks(result, schema_only):
    output = to_schema_only(result) if schema_only else result
    text = json.dumps(output)
    leaked = [v for v in _forbidden_values() if json.dumps(v) in text]
    assert not leaked, leaked[:5]


def test_schema_only_drops_counts_but_keeps_new_keys(result):
    text = json.dumps(to_schema_only(result))
    for key in ("row_count", "unique_count", "code_list", "missing_count", "match_count"):
        assert '"%s"' % key not in text
    assert '"code_list_terms"' in text


def _canned(name, terms):
    return {
        "success": True,
        "file_path": "x.sas7bdat",
        "columns": [{"name": name, "label": None, "unique_count": len(terms), "sas_data_type": "character",
                     "code_list": {t: 1 for t in terms}, "code_list_coverage_pct": 100.0, "missing_count": 0}],
    }


def test_to_schema_only_defense_blocks_identifier_name():
    col = to_schema_only(_canned("SUBJID", ["A", "B"]))["columns"][0]
    assert "code_list_terms" not in col and "has_code_list" not in col
    assert col["code_list_excluded"] == "identifier"


def test_to_schema_only_defense_blocks_id_shaped_terms():
    col = to_schema_only(_canned("FOO", ["1001", "1002", "1003"]))["columns"][0]
    assert "code_list_terms" not in col
    assert col["code_list_excluded"] == "id_like_values"


def test_threshold_is_respected(tmp_path, monkeypatch):
    # GRPX: 36 distinct of 600 non-missing = 6%
    assert "code_list" in _cols(_analyze(_frame(), tmp_path, monkeypatch, threshold=0.1))["GRPX"]
    col = _cols(_analyze(_frame(), tmp_path, monkeypatch, threshold=0.05))["GRPX"]
    assert "code_list" not in col
    assert col["code_list_excluded"] == "above_threshold"


def test_threshold_is_inclusive(tmp_path, monkeypatch):
    # LBTESTCD: 25 distinct of 600; 25 / 600 is below 5%, 15/600 = 2.5% is not
    assert "code_list" in _cols(_analyze(_frame(), tmp_path, monkeypatch, threshold=25 / 600))["LBTESTCD"]
    assert "code_list" not in _cols(_analyze(_frame(), tmp_path, monkeypatch, threshold=0.025))["LBTESTCD"]


def test_small_file_floor_is_ten_terms(tmp_path, monkeypatch):
    cols = _cols(_analyze(_small_frame(), tmp_path, monkeypatch))
    assert len(cols["CATX"]["code_list"]) == 10
    assert cols["CATY"]["code_list_excluded"] == "above_threshold"


def test_missing_values_are_not_terms_and_are_reported(result):
    race = _cols(result)["RACE"]
    assert race["missing_count"] == 60
    assert race["code_list_coverage_pct"] == 90.0
    assert sum(race["code_list"].values()) == 540
    assert all(term not in ("None", "nan", "") for term in race["code_list"])
    sparse = _cols(result)["SPARSE"]
    assert sparse["missing_count"] == ROWS - 15
    assert sparse["code_list_coverage_pct"] == 2.5
    assert sum(sparse["code_list"].values()) == 15


def test_all_missing_column(tmp_path, monkeypatch):
    df = _small_frame()
    df["EMPTYCAT"] = None
    assert _cols(_analyze(df, tmp_path, monkeypatch))["EMPTYCAT"]["code_list_excluded"] == "all_missing"


def test_output_is_deterministic(tmp_path, monkeypatch):
    first = _analyze(_frame(), tmp_path, monkeypatch)
    second = _analyze(_frame(), tmp_path, monkeypatch)
    assert json.dumps(first) == json.dumps(second)
    assert json.dumps(to_schema_only(first)) == json.dumps(to_schema_only(second))


def test_cli_threshold_default_and_validation():
    parser = cli._build_parser()
    assert parser.parse_args(["analyze", "x.sas7bdat"]).threshold == 0.05
    assert parser.parse_args(["analyze", "x.sas7bdat", "--threshold", "1"]).threshold == 1.0
    for bad in ("1.5", "-0.1", "nan", "abc"):
        with pytest.raises(SystemExit):
            parser.parse_args(["analyze", "x.sas7bdat", "--threshold", bad])


# --- review round 1 regressions (synthetic values only) ---


def _review_frame() -> pd.DataFrame:
    import datetime as dt

    rows = range(400)
    return pd.DataFrame(
        {
            "SITEID": ["S1", "S2", "S3", "S4"] * 100,
            "ID_SUBJ": ["S%02d" % (1 + i % 8) for i in rows],
            "SCREENNUM": ["%02d" % (1 + i % 8) for i in rows],
            "RANDOMNUM": ["R%02d" % (1 + i % 8) for i in rows],
            "VISIT": ["2024-0%d-15" % (1 + i % 4) for i in rows],
            "COLLECTED": [dt.time(8 + i % 4, 30) for i in rows],
            "TEMPREADING": [["36.5", "37.0", "36.8", "37.2"][i % 4] for i in rows],
            "AENOTE": [["seen by nurse", "patient felt better"][i % 2] for i in rows],
            "VISIT_NAME": [["Week 2 Day 1 Follow-up Call", "Week 4 Day 1 Follow-up Call"][i % 2] for i in rows],
        }
    )


@pytest.mark.parametrize(
    "name, reason",
    [
        ("ID_SUBJ", "identifier"),
        ("SCREENNUM", "identifier"),
        ("RANDOMNUM", "identifier"),
        ("VISIT", "date_time"),
        ("COLLECTED", "date_time"),
        ("TEMPREADING", "result"),
        ("AENOTE", "free_text"),
    ],
)
def test_review_leaks_are_closed(tmp_path, monkeypatch, name, reason):
    res = _analyze(_review_frame(), tmp_path, monkeypatch)
    col = _cols(res)[name]
    assert "code_list" not in col
    assert col["code_list_excluded"] == reason
    assert "code_list_terms" not in _cols(to_schema_only(res))[name]


def test_country_needs_two_real_sites_per_country(tmp_path, monkeypatch):
    df = _small_frame()
    df["SITEID"] = ["S1", None] * 20  # USA has one real site plus blanks
    df["COUNTRY"] = ["USA"] * 40
    assert _cols(_analyze(df, tmp_path, monkeypatch))["COUNTRY"]["code_list_excluded"] == "quasi_identifier_country"


def test_raw_visit_labels_with_many_words_are_kept(tmp_path, monkeypatch):
    assert "code_list" in _cols(_analyze(_review_frame(), tmp_path, monkeypatch))["VISIT_NAME"]


def test_no_term_cap_beyond_threshold(tmp_path, monkeypatch):
    df = pd.DataFrame()
    df["LBTESTCD"] = ["TC" + chr(65 + i % 25) + chr(65 + (i % 250) // 25) for i in range(6000)]  # 250 terms
    assert len(_cols(_analyze(df, tmp_path, monkeypatch))["LBTESTCD"]["code_list"]) == 250


def test_schema_only_keeps_three_digit_visitnum_codes():
    res = {"columns": [{"name": "VISITNUM", "code_list": {"101": 5, "102": 5, "103": 5}},
                       {"name": "FOO", "code_list": {"101": 5, "102": 5}}]}
    cols = _cols(to_schema_only(res))
    assert cols["VISITNUM"]["code_list_terms"] == ["101", "102", "103"]
    assert "code_list_terms" not in cols["FOO"]


def test_schema_only_drops_terms_for_date_columns():
    res = {"columns": [{"name": "VISIT", "code_list": {"2024-01-15": 3},
                        "date_format_analysis": {"is_date": True, "formats": []}}]}
    assert "code_list_terms" not in _cols(to_schema_only(res))["VISIT"]


# --- review round 2 regressions (synthetic values only) ---


def _review2_frame() -> pd.DataFrame:
    rows = range(400)
    return pd.DataFrame(
        {
            "PERSON_CODE": [["ALFA", "BRAVO"][i % 2] for i in rows],
            "COUNTRY": ["USA"] * 400,
            "INVID": [["INV A", "INV B"][i % 2] for i in rows],
            "VISIT": [["2024-01-15", "01/16/2024"][i % 2] for i in rows],
            "VISITTM": [["08:30:00", "09:15:00"][i % 2] for i in rows],
            "TEMP": [["36.5 C", "37.2 C", "98.5 %"][i % 3] for i in rows],
            "VISIT_NAME": [["V10", "V11"][i % 2] for i in rows],
            "VISIT_LABEL": [["Unscheduled follow-up telephone contact after discharge",
                             "Scheduled follow-up telephone contact after discharge"][i % 2] for i in rows],
            "TREATMENT_ARM": [["Drug A 10 mg once daily for twelve weeks then taper",
                               "Placebo matching Drug A once daily for twelve weeks"][i % 2] for i in rows],
        }
    )


@pytest.mark.parametrize(
    "name, reason",
    [
        ("PERSON_CODE", "identifier"),
        ("COUNTRY", "quasi_identifier_country"),
        ("VISIT", "date_time"),
        ("TEMP", "result"),
    ],
)
def test_review2_leaks_are_closed(tmp_path, monkeypatch, name, reason):
    df = _review2_frame()
    res = _analyze(df, tmp_path, monkeypatch, labels={"PERSON_CODE": "Subject Identifier"})
    col = _cols(res)[name]
    assert "code_list" not in col, col
    assert col["code_list_excluded"] == reason
    assert "code_list_terms" not in _cols(to_schema_only(res))[name]


def test_review2_raw_visit_and_arm_labels_kept(tmp_path, monkeypatch):
    cols = _cols(_analyze(_review2_frame(), tmp_path, monkeypatch))
    assert set(cols["VISIT_NAME"]["code_list"]) == {"V10", "V11"}
    assert len(cols["VISIT_LABEL"]["code_list"]) == 2
    assert len(cols["TREATMENT_ARM"]["code_list"]) == 2


def test_schema_only_rechecks_dates_and_id_labels():
    res = {"columns": [
        {"name": "VISIT", "code_list": {"2024-01-15": 3, "01/16/2024": 3}},
        {"name": "ALIAS", "label": "Patient code", "code_list": {"ALFA": 3, "BRAVO": 3}},
    ]}
    cols = _cols(to_schema_only(res))
    assert cols["VISIT"]["code_list_excluded"] == "date_time"
    assert cols["ALIAS"]["code_list_excluded"] == "identifier"


# --- final review regressions (synthetic values only) ---


def _review3_frame() -> pd.DataFrame:
    rows = range(400)
    return pd.DataFrame(
        {
            "VISIT_ID": [["V-A", "V-B"][i % 2] for i in rows],
            "VISIT_NOTE": [["late", "phone"][i % 2] for i in rows],
            "VISIT_COMMENT": [["late", "phone"][i % 2] for i in rows],
            "VISIT_READING": [["high", "low"][i % 2] for i in rows],
            "SITE_ARM": [[7, 9][i % 2] for i in rows],
            "SUBJECT_VISIT": [["ALFA", "BRAVO"][i % 2] for i in rows],
            "VISIT_GROUP": [["ALFA", "BRAVO"][i % 2] for i in rows],
            "TRIAL": [["ALFA", "BRAVO"][i % 2] for i in rows],
            "PAIN": [["MILD", "SEVERE"][i % 2] for i in rows],
            "PAINN": [[3, 8][i % 2] for i in rows],
            "VISIT": [["BASELINE", "FOLLOW-UP", "BASELINE", "2024-03-05"][i % 4] for i in rows],
            "VISIT_NAME": [["V10", "V11"][i % 2] for i in rows],
            "VISIT_TEMP": [["36.5", "37.5"][i % 2] for i in rows],
        }
    )


@pytest.mark.parametrize(
    "name, reason",
    [
        ("VISIT_TEMP", "result"),  # loose name, decimal values
        ("VISIT_ID", "identifier"),
        ("VISIT_NOTE", "free_text"),
        ("VISIT_COMMENT", "free_text"),
        ("VISIT_READING", "result"),
        ("SITE_ARM", "identifier"),
        ("SUBJECT_VISIT", "identifier"),
        ("VISIT_GROUP", "identifier"),  # loose name, but its label says subject number
        ("TRIAL", "identifier"),  # sponsor study code by label
        ("PAINN", "numeric_measurement"),  # PAIN is not a coded name, so PAINN is a score
        ("VISIT", "date_time"),  # one date among visit names is enough
    ],
)
def test_review3_leaks_are_closed(tmp_path, monkeypatch, name, reason):
    labels = {"VISIT_GROUP": "Subject number", "TRIAL": "Sponsor study code", "SITE_ARM": "Site Identifier"}
    res = _analyze(_review3_frame(), tmp_path, monkeypatch, labels=labels)
    col = _cols(res)[name]
    assert "code_list" not in col, col
    assert col["code_list_excluded"] == reason
    assert "code_list_terms" not in _cols(to_schema_only(res))[name]


def test_site_status_is_not_counted_as_sites(tmp_path, monkeypatch):
    rows = range(400)  # one real site per country; SITE_STATUS only says OPEN/CLOSED
    df = pd.DataFrame({"COUNTRY": [["USA", "CAN"][i % 2] for i in rows],
                       "SITE_STATUS": [["OPEN", "CLOSED"][(i // 2) % 2] for i in rows]})
    assert _cols(_analyze(df, tmp_path, monkeypatch))["COUNTRY"]["code_list_excluded"] == "quasi_identifier_country"


def test_review3_raw_visit_name_still_kept(tmp_path, monkeypatch):
    cols = _cols(_analyze(_review3_frame(), tmp_path, monkeypatch))
    assert set(cols["VISIT_NAME"]["code_list"]) == {"V10", "V11"}


def test_schema_only_rechecks_loose_names_labels_and_single_dates():
    res = {"columns": [
        {"name": "VISIT_ID", "code_list": {"V-A": 3}},
        {"name": "VISIT_TEMP", "code_list": {"36.5": 3, "37.5": 3}},
        {"name": "VISIT_GROUP", "label": "Subject number", "code_list": {"ALFA": 3}},
        {"name": "VISIT", "code_list": {"BASELINE": 3, "FOLLOW-UP": 3, "2024-03-05": 1}},
        # is_date metadata alone must drop terms that do not look like dates
        {"name": "EPOCH", "code_list": {"SCREENING": 3}, "date_format_analysis": {"is_date": True}},
    ]}
    cols = _cols(to_schema_only(res))
    assert [cols[n]["code_list_excluded"] for n in ("VISIT_ID", "VISIT_TEMP", "VISIT_GROUP", "VISIT", "EPOCH")] == [
        "identifier", "result", "identifier", "date_time", "date_time"]
