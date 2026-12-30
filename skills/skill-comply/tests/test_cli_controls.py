"""Offline regressions for combined CLI controls and saved-spec ownership."""
import subprocess
import sys

import pytest
import yaml
from scripts import parser, run
from scripts.grader import ComplianceResult
from scripts.parser import ComplianceSpec, Detector, Step
from scripts.runner import ScenarioRun
from scripts.scenario_generator import Scenario

SPEC = ComplianceSpec("fixture", "Fixture", "rule.md", "1", (
    Step("read", "Read the source", True, Detector("A Read call")),
), 0.6)
SCENARIO = Scenario("controls", 1, "supportive", "fixture", "inspect", ())


@pytest.fixture
def offline(monkeypatch, tmp_path):
    skill = tmp_path / "SKILL.md"
    skill.write_text("fixture skill", encoding="utf-8")
    seen = {"generation": 0, "scenarios": 0, "classifier": []}

    def generate(*_a, **_k):
        seen["generation"] += 1
        return SPEC

    def scenarios(*_a, **kwargs):
        seen["scenarios"] += 1
        seen["scenario_timeout"] = kwargs["timeout"]
        return [SCENARIO]

    def grade(spec, *_a, **kwargs):
        seen["classifier"].append(kwargs["classifier_timeout"])
        return ComplianceResult(spec.id, (), 1.0, False, {})

    monkeypatch.setattr(run, "generate_spec", generate)
    monkeypatch.setattr(run, "generate_scenarios", scenarios)
    monkeypatch.setattr(run, "run_scenario", lambda *_a, **_k: ScenarioRun(SCENARIO, (), tmp_path))
    monkeypatch.setattr(run, "grade", grade)
    monkeypatch.setattr(run, "generate_report", lambda *_a, **_k: "# Report\n\nBody\n")

    def invoke(*args, output=None):
        output = output or tmp_path / "report.md"
        monkeypatch.setattr(sys, "argv", ["skill-comply", str(skill), "--output", str(output), *args])
        run.main()
        return output

    return invoke, seen


@pytest.mark.parametrize("stage", ["generate_spec", "generate_scenarios", "grade"])
def test_generation_timeout_exits_with_actionable_error(stage, offline, monkeypatch, caplog, tmp_path):
    invoke, _ = offline

    def timeout(*_a, **_k):
        raise subprocess.TimeoutExpired(["claude"], 7)

    previous = tmp_path / "report.md"
    previous.write_text("previous result")
    monkeypatch.setattr(run, stage, timeout)
    with pytest.raises(SystemExit) as error:
        invoke("--gen-timeout", "7")
    assert error.value.code == 1
    assert "--gen-timeout" in caplog.text
    assert previous.read_text() == "previous result"


@pytest.mark.parametrize("value", ["", " ", ",", " , "])
def test_empty_tool_list_fails_before_generation(value, offline):
    invoke, seen = offline
    with pytest.raises(SystemExit) as error:
        invoke("--allowed-tools", value, "--dry-run")
    assert error.value.code == 2
    assert seen["generation"] == seen["scenarios"] == 0


def test_pinned_spec_combines_with_generation_timeout(offline, tmp_path):
    invoke, seen = offline
    saved = tmp_path / "baseline.yaml"
    parser.dump_spec(SPEC, saved)
    invoke("--spec", str(saved), "--gen-timeout", "321")
    assert seen["generation"] == 0
    assert seen["scenario_timeout"] == 321
    assert seen["classifier"] == [321]


def test_dry_run_preserves_the_previous_report_spec(offline, tmp_path):
    invoke, _ = offline
    report = invoke()
    saved = tmp_path / "report.spec.yaml"
    before = saved.read_bytes()
    report_before = report.read_bytes()
    invoke("--dry-run")
    assert saved.read_bytes() == before
    assert report.read_bytes() == report_before
    assert (tmp_path / "report.2.spec.yaml").is_file()
    assert "report.spec.yaml" in report.read_text()


def test_reused_spec_is_named_in_the_report(offline, tmp_path):
    invoke, _ = offline
    saved = tmp_path / "baseline.yaml"
    parser.dump_spec(SPEC, saved)
    report = invoke("--spec", str(saved))
    assert "baseline.yaml" in report.read_text()


@pytest.mark.parametrize("collision", ["spec", "skill", "directory"])
def test_output_collision_fails_before_generation(collision, offline, tmp_path):
    invoke, seen = offline
    saved = tmp_path / "baseline.yaml"
    parser.dump_spec(SPEC, saved)
    output = {"spec": saved, "skill": tmp_path / "SKILL.md", "directory": tmp_path}[collision]
    before = saved.read_bytes()
    with pytest.raises(SystemExit) as error:
        invoke("--spec", str(saved), output=output)
    assert error.value.code == 1
    assert saved.read_bytes() == before
    assert seen["scenarios"] == 0


def test_saved_spec_does_not_follow_existing_symlink(offline, tmp_path):
    invoke, _ = offline
    other = tmp_path / "user-owned.yaml"
    other.write_text("private fixture", encoding="utf-8")
    try:
        (tmp_path / "report.spec.yaml").symlink_to(other)
    except OSError:
        pytest.skip("symlinks unavailable")
    invoke("--dry-run")
    assert other.read_text() == "private fixture"
    assert (tmp_path / "report.2.spec.yaml").is_file()


@pytest.mark.parametrize("mutation", ["threshold", "required", "empty", "duplicate", "reference", "after_reference", "detector", "numeric_id", "nan", "huge"])
def test_bad_spec_rejected_before_scenarios(mutation, offline, tmp_path, caplog):
    invoke, seen = offline
    saved = tmp_path / "bad.yaml"
    parser.dump_spec(SPEC, saved)
    raw = yaml.safe_load(saved.read_text())
    if mutation == "threshold":
        raw["scoring"]["threshold_promote_to_hook"] = "high"
    elif mutation == "required":
        raw["steps"][0]["required"] = "false"
    elif mutation == "empty":
        raw["steps"] = []
    elif mutation == "duplicate":
        raw["steps"] *= 2
    elif mutation == "reference":
        raw["steps"][0]["detector"]["before_step"] = "missing"
    elif mutation == "detector":
        raw["steps"][0]["detector"] = []
    elif mutation == "after_reference":
        raw["steps"][0]["detector"]["after_step"] = "missing"
    elif mutation == "numeric_id":
        raw["steps"][0]["id"] = 123
    elif mutation == "nan":
        raw["scoring"]["threshold_promote_to_hook"] = float("nan")
    elif mutation == "huge":
        raw["scoring"]["threshold_promote_to_hook"] = 10**400
    saved.write_text(yaml.safe_dump(raw))
    with pytest.raises(SystemExit) as error:
        invoke("--spec", str(saved))
    assert error.value.code == 1
    assert str(saved) in caplog.text
    assert seen["scenarios"] == 0


def test_invalid_utf8_spec_fails_before_scenarios(offline, tmp_path):
    invoke, seen = offline
    saved = tmp_path / "bad.yaml"
    saved.write_bytes(b"\xff")
    with pytest.raises(SystemExit) as error:
        invoke("--spec", str(saved))
    assert error.value.code == 1
    assert seen["scenarios"] == 0


def test_generator_retries_semantically_invalid_spec(monkeypatch, tmp_path):
    from scripts import spec_generator

    saved = tmp_path / "good.yaml"
    parser.dump_spec(SPEC, saved)
    valid = saved.read_text()
    bad = valid.replace("threshold_promote_to_hook: 0.6", "threshold_promote_to_hook: high")
    skill = tmp_path / "SKILL.md"
    skill.write_text("fixture skill")
    responses = iter([bad, valid])
    calls = []

    def fake_claude(argv, **kwargs):
        calls.append(kwargs["input"])
        return subprocess.CompletedProcess(argv, 0, stdout=next(responses), stderr="")

    monkeypatch.setattr(spec_generator.subprocess, "run", fake_claude)
    assert spec_generator.generate_spec(skill) == SPEC
    assert len(calls) == 2
    assert "threshold_promote_to_hook" in calls[1]
    assert "<file path provided>" not in calls[0]
    assert "source_rule: SKILL.md" in calls[0]


def test_outputs_with_different_suffixes_have_distinct_specs(offline, tmp_path):
    invoke, _ = offline
    invoke("--dry-run", output=tmp_path / "run.1")
    invoke("--dry-run", output=tmp_path / "run.2")
    assert (tmp_path / "run.1.spec.yaml").is_file()
    assert (tmp_path / "run.2.spec.yaml").is_file()


@pytest.mark.parametrize("parent_kind", ["file", "dangling_symlink"])
def test_bad_output_parent_fails_before_generation(parent_kind, offline, monkeypatch, tmp_path):
    invoke, seen = offline
    parent = tmp_path / "parent"
    if parent_kind == "file":
        parent.write_text("user-owned fixture")
    else:
        try:
            parent.symlink_to(tmp_path / "missing")
        except OSError:
            pytest.skip("symlinks unavailable")
    monkeypatch.setattr(run, "_save_new_spec", lambda *_a: pytest.fail("must reject before saving"))
    with pytest.raises(SystemExit) as error:
        invoke(output=parent / "report.md")
    assert error.value.code == 1
    assert seen["generation"] == 0
