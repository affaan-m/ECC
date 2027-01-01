from pathlib import Path
from types import SimpleNamespace

import pytest

pytestmark = pytest.mark.unit


@pytest.fixture(scope="module")
def reopen_check():
    skill = Path(__file__).resolve().parents[1] / "skills/audio-plugin-state-recall/SKILL.md"
    source = skill.read_text().split("```python\n", 1)[1].split("\n```", 1)[0]
    namespace = {"__file__": "reopen_check.py"}
    exec(compile(source, "reopen_check.py", "exec"), namespace)
    return namespace


@pytest.mark.parametrize("opened", [{}, {"gain": float("nan")}, {"gain": None}, {"gain": "unreadable"}])
def test_unusable_reopened_reading_is_incomplete_not_lost(reopen_check, opened):
    lost, still = reopen_check["recall_findings"]({"gain": 0.95}, opened, {"gain": 0.95}, [])

    assert lost == []
    assert still == ["gain"]


def test_finite_reopened_mismatch_is_lost(reopen_check):
    lost, still = reopen_check["recall_findings"]({"gain": 0.95}, {"gain": 0.5}, {"gain": 0.95}, [])

    assert lost == ["gain: saved 0.9500, came back as 0.5000"]
    assert still == []


def test_matching_reopened_reading_passes(reopen_check):
    assert reopen_check["recall_findings"]({"gain": 0.95}, {"gain": 0.95}, {"gain": 0.95}, []) == ([], [])


def test_nonfinite_saved_reading_remains_incomplete(reopen_check):
    lost, still = reopen_check["recall_findings"]({"gain": float("nan")}, {"gain": 0.95}, {"gain": 0.95}, ["gain"])

    assert lost == []
    assert still == ["gain"]


def test_special_controls_require_explicit_separate_testing(reopen_check):
    plugin = SimpleNamespace(parameters={
        "bypass": SimpleNamespace(raw_value=0.0),
        "program": SimpleNamespace(raw_value=1.0),
        "gain": SimpleNamespace(raw_value=0.5),
        "meter": SimpleNamespace(raw_value=0.0),
    })

    assert reopen_check["knobs"](plugin, ["meter"]) == {"bypass": 0.0, "program": 1.0, "gain": 0.5}
