"""Tests for the configurable `claude -p --allowedTools` list.

The `claude` subprocess is mocked; no model runs.
"""

import subprocess
import sys
from pathlib import Path

import pytest

from scripts import run, runner
from scripts.grader import ComplianceResult
from scripts.parser import ComplianceSpec, Detector, Step
from scripts.runner import ScenarioRun
from scripts.scenario_generator import Scenario

SCENARIO = Scenario("tools-scenario", 1, "supportive", "fixture", "inspect", ())
SPEC = ComplianceSpec(
    "tools-fixture", "Tools fixture", "rule.md", "1",
    (Step("route", "Invoke the skill", True, Detector("A Skill call")),),
    0.7,
)


def _claude_argv(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, **kwargs: str,
) -> list[str]:
    """Run one scenario against a fake `claude` and return the argv it received."""
    monkeypatch.setattr(runner, "SANDBOX_BASE", tmp_path)
    monkeypatch.setattr(runner, "_setup_sandbox", lambda *_a, **_k: None)
    captured: dict = {}

    def fake_claude(command: list[str], **_kwargs: object) -> subprocess.CompletedProcess:
        captured["command"] = command
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    monkeypatch.setattr(runner.subprocess, "run", fake_claude)
    runner.run_scenario(SCENARIO, **kwargs)
    return captured["command"]


def _allowlist(command: list[str]) -> str:
    return command[command.index("--allowedTools") + 1]


def test_default_allowlist_is_unchanged(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    command = _claude_argv(tmp_path, monkeypatch)
    assert _allowlist(command) == "Read,Write,Edit,Bash,Glob,Grep"


def test_allowed_tools_reach_claude(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    command = _claude_argv(tmp_path, monkeypatch, allowed_tools="Read,Skill")
    assert _allowlist(command) == "Read,Skill"


@pytest.mark.parametrize("value", ["", "   "])
def test_blank_allowlist_is_rejected_before_claude_runs(
    value: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(runner, "SANDBOX_BASE", tmp_path)
    monkeypatch.setattr(runner.subprocess, "run", lambda *_a, **_k: pytest.fail("claude must not start"))
    with pytest.raises(ValueError, match="allowed_tools"):
        runner.run_scenario(SCENARIO, allowed_tools=value)


def _run_cli(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, *args: str) -> dict:
    """Run run.main() offline and record the kwargs run_scenario received."""
    seen: dict = {}
    skill = tmp_path / "SKILL.md"
    skill.write_text("fixture skill", encoding="utf-8")

    def fake_run_scenario(scenario: Scenario, **kwargs: object) -> ScenarioRun:
        seen.update(kwargs)
        return ScenarioRun(scenario, (), tmp_path)

    monkeypatch.setattr(run, "generate_spec", lambda *_a, **_k: SPEC)
    monkeypatch.setattr(run, "generate_scenarios", lambda *_a, **_k: [SCENARIO])
    monkeypatch.setattr(run, "run_scenario", fake_run_scenario)
    monkeypatch.setattr(run, "grade", lambda spec, *_a, **_k: ComplianceResult(spec.id, (), 0.9, True, {}))
    monkeypatch.setattr(run, "generate_report", lambda *_a, **_k: "# report\n\nbody\n")
    monkeypatch.setattr(
        sys, "argv", ["skill-comply", str(skill), "--output", str(tmp_path / "r.md"), *args],
    )
    run.main()
    return seen


def test_cli_flag_reaches_run_scenario(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    seen = _run_cli(monkeypatch, tmp_path, "--allowed-tools", "Read,Skill")
    assert seen["allowed_tools"] == "Read,Skill"


def test_cli_default_is_the_runner_default(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    seen = _run_cli(monkeypatch, tmp_path)
    assert seen["allowed_tools"] == runner.DEFAULT_ALLOWED_TOOLS
