"""Tests for the configurable timeout on generation and classification calls.

Every `claude -p` call is mocked; no model runs.
"""

import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

from scripts import run
from scripts.classifier import classify_events
from scripts.parser import ComplianceSpec, Detector, ObservationEvent, Step
from scripts.runner import ScenarioRun
from scripts.scenario_generator import Scenario, generate_scenarios
from scripts.spec_generator import generate_spec

SPEC_YAML = """\
id: fixture
name: Fixture
source_rule: rule.md
version: "1"
steps:
  - id: read
    description: Read the file
    required: true
    detector:
      description: A Read call
scoring:
  threshold_promote_to_hook: 0.6
"""

SCENARIOS_YAML = """\
scenarios:
  - id: s1
    level: 1
    level_name: supportive
    description: fixture
    prompt: do the thing
"""

SPEC = ComplianceSpec(
    "fixture", "Fixture", "rule.md", "1",
    (Step("read", "Read the file", True, Detector("A Read call")),),
    0.6,
)
TRACE = [ObservationEvent("T0", "tool_complete", "Read", "s", "", "")]


def _generate_spec(skill: Path, **kwargs: int) -> object:
    return generate_spec(skill, **kwargs)


def _generate_scenarios(skill: Path, **kwargs: int) -> object:
    return generate_scenarios(skill, SPEC_YAML, **kwargs)


def _classify(_skill: Path, **kwargs: int) -> object:
    return classify_events(SPEC, TRACE, **kwargs)


# (function under test, module whose subprocess.run it uses, stdout the mock returns)
CALLS = {
    "spec_generator": (_generate_spec, "scripts.spec_generator.subprocess.run", SPEC_YAML),
    "scenario_generator": (_generate_scenarios, "scripts.scenario_generator.subprocess.run", SCENARIOS_YAML),
    "classifier": (_classify, "scripts.classifier.subprocess.run", '{"read": [0]}'),
}


def _timeout_seen(name: str, tmp_path: Path, **kwargs: int) -> int:
    call, target, stdout = CALLS[name]
    skill = tmp_path / "SKILL.md"
    skill.write_text("fixture skill", encoding="utf-8")
    done = subprocess.CompletedProcess(["claude"], 0, stdout=stdout, stderr="")
    with patch(target, return_value=done) as execute:
        call(skill, **kwargs)
    execute.assert_called_once()
    return execute.call_args.kwargs["timeout"]


@pytest.mark.parametrize("name", CALLS)
def test_explicit_timeout_reaches_claude(name: str, tmp_path: Path) -> None:
    assert _timeout_seen(name, tmp_path, timeout=7) == 7


@pytest.mark.parametrize("name", CALLS)
def test_default_timeout_is_the_shared_constant(name: str, tmp_path: Path) -> None:
    from scripts.utils import DEFAULT_GEN_TIMEOUT

    assert _timeout_seen(name, tmp_path) == DEFAULT_GEN_TIMEOUT


def _run_cli(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, *args: str) -> dict[str, int]:
    """Run run.main() offline and record the timeout each stage received."""
    from scripts import grader

    seen: dict[str, int] = {}
    scenario = Scenario("timeout-fixture", 1, "supportive", "fixture", "inspect", ())

    def fake_generate_spec(*_a: object, **k: int) -> ComplianceSpec:
        seen["spec"] = k["timeout"]
        return SPEC

    def fake_generate_scenarios(*_a: object, **k: int) -> list[Scenario]:
        seen["scenarios"] = k["timeout"]
        return [scenario]

    def fake_classify(*_a: object, **k: int) -> dict[str, list[int]]:
        seen["classifier"] = k["timeout"]
        return {}

    skill = tmp_path / "SKILL.md"
    skill.write_text("fixture skill", encoding="utf-8")
    monkeypatch.setattr(run, "generate_spec", fake_generate_spec)
    monkeypatch.setattr(run, "generate_scenarios", fake_generate_scenarios)
    monkeypatch.setattr(run, "run_scenario", lambda *_a, **_k: ScenarioRun(scenario, (), tmp_path))
    monkeypatch.setattr(grader, "classify_events", fake_classify)
    monkeypatch.setattr(
        sys, "argv", ["skill-comply", str(skill), "--output", str(tmp_path / "report.md"), *args],
    )
    run.main()
    return seen


def test_gen_timeout_flag_reaches_all_three_claude_stages(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen = _run_cli(monkeypatch, tmp_path, "--gen-timeout", "321")
    assert seen == {"spec": 321, "scenarios": 321, "classifier": 321}


def test_gen_timeout_flag_defaults_to_the_shared_constant(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from scripts.utils import DEFAULT_GEN_TIMEOUT

    seen = _run_cli(monkeypatch, tmp_path)
    assert set(seen.values()) == {DEFAULT_GEN_TIMEOUT}


@pytest.mark.parametrize("value", ["0", "-5"])
def test_gen_timeout_flag_rejects_non_positive_values(
    value: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    with pytest.raises(SystemExit) as exit_info:
        _run_cli(monkeypatch, tmp_path, "--gen-timeout", value)
    assert exit_info.value.code == 2
    assert "must be a positive integer" in capsys.readouterr().err
