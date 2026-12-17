"""Tests for saving a generated compliance spec and reusing it with --spec.

Every model call is mocked; no `claude -p` process runs.
"""

import sys
from pathlib import Path

import pytest
from scripts import parser as spec_parser
from scripts import run
from scripts.grader import ComplianceResult
from scripts.parser import ComplianceSpec, Detector, Step
from scripts.runner import ScenarioRun
from scripts.scenario_generator import Scenario

SPEC = ComplianceSpec(
    "reuse-fixture", "Reuse fixture", "rule.md", "1",
    (
        Step("read", "Read the file: first", True, Detector("A Read call")),
        Step(
            "test", "Run the tests (café)", False,
            Detector("A pytest run", after_step="read", before_step="commit"),
        ),
        Step("commit", "Commit", True, Detector("A git commit")),
    ),
    0.7,
)
SCENARIO = Scenario("reuse-scenario", 1, "supportive", "fixture", "inspect", ())


def test_saved_spec_parses_back_to_the_same_spec(tmp_path: Path) -> None:
    path = tmp_path / "nested" / "spec.yaml"
    spec_parser.dump_spec(SPEC, path)
    assert spec_parser.parse_spec(path) == SPEC


def test_bundled_fixture_spec_round_trips(tmp_path: Path) -> None:
    fixture = Path(__file__).parent.parent / "fixtures" / "tdd_spec.yaml"
    spec = spec_parser.parse_spec(fixture)
    copy = tmp_path / "copy.yaml"
    spec_parser.dump_spec(spec, copy)
    assert spec_parser.parse_spec(copy) == spec


def test_unset_ordering_constraints_are_not_written(tmp_path: Path) -> None:
    path = tmp_path / "spec.yaml"
    spec_parser.dump_spec(SPEC, path)
    text = path.read_text(encoding="utf-8")
    assert text.count("after_step") == 1
    assert text.count("before_step") == 1


def _run_cli(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, *args: str) -> dict:
    """Run run.main() offline and record what each stage received."""
    seen: dict = {"generate_spec_calls": 0}
    skill = tmp_path / "SKILL.md"
    skill.write_text("fixture skill", encoding="utf-8")

    def fake_generate_spec(*_a: object, **_k: object) -> ComplianceSpec:
        seen["generate_spec_calls"] += 1
        return SPEC

    def fake_generate_scenarios(_skill: Path, spec_yaml: str, **_k: object) -> list[Scenario]:
        seen["scenario_spec_yaml"] = spec_yaml
        return [SCENARIO]

    def fake_grade(spec: ComplianceSpec, _observations: list, **_k: object) -> ComplianceResult:
        seen["graded_spec"] = spec
        return ComplianceResult(spec.id, (), 0.9, True, {})

    monkeypatch.setattr(run, "generate_spec", fake_generate_spec)
    monkeypatch.setattr(run, "generate_scenarios", fake_generate_scenarios)
    monkeypatch.setattr(run, "run_scenario", lambda *_a, **_k: ScenarioRun(SCENARIO, (), tmp_path))
    monkeypatch.setattr(run, "grade", fake_grade)
    monkeypatch.setattr(run, "generate_report", lambda *_a, **_k: "# report\n\nbody\n")
    monkeypatch.setattr(sys, "argv", ["skill-comply", str(skill), *args])
    run.main()
    return seen


def test_generated_spec_is_saved_beside_the_report(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    out = tmp_path / "out"
    _run_cli(monkeypatch, tmp_path, "--output", str(out / "my-run.md"))
    saved = out / "my-run.spec.yaml"
    assert saved.is_file(), "the generated spec must be saved so a later run can reuse it"
    assert spec_parser.parse_spec(saved) == SPEC


def test_dry_run_saves_the_spec_it_generated(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    out = tmp_path / "out"
    _run_cli(monkeypatch, tmp_path, "--dry-run", "--output", str(out / "my-run.md"))
    assert spec_parser.parse_spec(out / "my-run.spec.yaml") == SPEC
    assert not (out / "my-run.md").exists(), "a dry run still writes no report"


def test_spec_flag_reuses_the_saved_spec_without_generating(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    saved = tmp_path / "saved.spec.yaml"
    spec_parser.dump_spec(SPEC, saved)
    seen = _run_cli(monkeypatch, tmp_path, "--spec", str(saved), "--output", str(tmp_path / "r.md"))
    assert seen["generate_spec_calls"] == 0
    assert seen["graded_spec"] == SPEC, "scenarios are graded against the saved steps"
    assert "Read the file: first" in seen["scenario_spec_yaml"]
    assert not (tmp_path / "r.spec.yaml").exists(), "a reused spec is not saved again"


@pytest.mark.parametrize("content", [None, "steps: [not, a, spec", "id: x\n"])
def test_spec_flag_rejects_a_missing_or_unreadable_spec(
    content: str | None, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    bad = tmp_path / "bad.spec.yaml"
    if content is not None:
        bad.write_text(content, encoding="utf-8")
    with pytest.raises(SystemExit) as exit_info:
        _run_cli(monkeypatch, tmp_path, "--spec", str(bad), "--output", str(tmp_path / "r.md"))
    assert exit_info.value.code == 1
    assert "spec" in caplog.text.lower()


def test_spec_rejects_duplicate_required_keys_with_line_diagnostic(tmp_path: Path) -> None:
    path = tmp_path / "duplicate.spec.yaml"
    path.write_text(
        "id: duplicate\n"
        "name: Duplicate\n"
        "source_rule: rule.md\n"
        "version: 1\n"
        "steps:\n"
        "  - id: only\n"
        "    description: Only\n"
        "    required: true\n"
        "    required: false\n"
        "    detector:\n"
        "      description: Only event\n"
        "scoring:\n"
        "  threshold_promote_to_hook: 0.5\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="duplicate mapping key 'required' at line 9, column 5"):
        spec_parser.parse_spec(path)


def test_spec_rejects_contradictory_ordering_constraints(tmp_path: Path) -> None:
    path = tmp_path / "contradictory.spec.yaml"
    path.write_text(
        "id: contradictory\n"
        "name: Contradictory\n"
        "source_rule: rule.md\n"
        "version: 1\n"
        "steps:\n"
        "  - id: A\n"
        "    description: Event A\n"
        "    required: true\n"
        "    detector:\n"
        "      description: Event A\n"
        "      after_step: B\n"
        "      before_step: B\n"
        "  - id: B\n"
        "    description: Event B\n"
        "    required: true\n"
        "    detector:\n"
        "      description: Event B\n"
        "scoring:\n"
        "  threshold_promote_to_hook: 0.5\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="after_step and before_step cannot name the same step"):
        spec_parser.parse_spec(path)
