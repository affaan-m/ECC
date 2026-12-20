"""Parse observation traces (JSONL) and compliance specs (YAML)."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import yaml


class UniqueKeyLoader(yaml.SafeLoader):
    pass


def _construct_unique_mapping(loader: UniqueKeyLoader, node: yaml.Node, deep: bool = False) -> dict:
    mapping = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node, deep=True)
        if key in mapping:
            mark = key_node.start_mark
            raise ValueError(f"duplicate mapping key {key!r} at line {mark.line + 1}, column {mark.column + 1}")
        mapping[key] = loader.construct_object(value_node, deep=deep)
    return mapping


UniqueKeyLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG,
    _construct_unique_mapping,
)


@dataclass(frozen=True)
class ObservationEvent:
    timestamp: str
    event: str
    tool: str
    session: str
    input: str
    output: str


@dataclass(frozen=True)
class Detector:
    description: str
    after_step: str | None = None
    before_step: str | None = None


@dataclass(frozen=True)
class Step:
    id: str
    description: str
    required: bool
    detector: Detector


@dataclass(frozen=True)
class ComplianceSpec:
    id: str
    name: str
    source_rule: str
    version: str
    steps: tuple[Step, ...]
    threshold_promote_to_hook: float


def parse_trace(path: Path) -> list[ObservationEvent]:
    """Parse a JSONL observation trace file into sorted events."""
    if not path.is_file():
        raise FileNotFoundError(f"Trace file not found: {path}")

    text = path.read_text(encoding="utf-8").strip()
    if not text:
        return []

    events: list[ObservationEvent] = []
    for i, line in enumerate(text.splitlines(), 1):
        try:
            raw = json.loads(line)
        except json.JSONDecodeError as e:
            raise ValueError(f"Invalid JSON at line {i}: {e}") from e
        try:
            events.append(ObservationEvent(
                timestamp=raw["timestamp"],
                event=raw["event"],
                tool=raw["tool"],
                session=raw["session"],
                input=raw.get("input", ""),
                output=raw.get("output", ""),
            ))
        except KeyError as e:
            raise ValueError(f"Missing required field {e} at line {i}") from e

    return sorted(events, key=lambda e: e.timestamp)


def dump_spec(spec: ComplianceSpec, path: Path) -> None:
    """Write a compliance spec as YAML that ``parse_spec`` reads back unchanged."""
    steps = []
    for step in spec.steps:
        detector = {"description": step.detector.description}
        if step.detector.after_step is not None:
            detector["after_step"] = step.detector.after_step
        if step.detector.before_step is not None:
            detector["before_step"] = step.detector.before_step
        steps.append({
            "id": step.id,
            "description": step.description,
            "required": step.required,
            "detector": detector,
        })
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("x", encoding="utf-8") as handle:
        handle.write(yaml.safe_dump(
            {
                "id": spec.id,
                "name": spec.name,
                "source_rule": spec.source_rule,
                "version": spec.version,
                "steps": steps,
                "scoring": {"threshold_promote_to_hook": spec.threshold_promote_to_hook},
            },
            sort_keys=False,
            allow_unicode=True,
        ))


def parse_spec(path: Path) -> ComplianceSpec:
    """Parse a YAML compliance spec file."""
    if not path.is_file():
        raise FileNotFoundError(f"Spec file not found: {path}")
    raw = yaml.load(path.read_text(encoding="utf-8"), Loader=UniqueKeyLoader)

    if not isinstance(raw, dict):
        raise ValueError("spec must be a mapping")
    if not isinstance(raw["steps"], list) or not raw["steps"]:
        raise ValueError("steps must be a non-empty list")

    steps: list[Step] = []
    for s in raw["steps"]:
        d = s["detector"]
        steps.append(Step(
            id=s["id"],
            description=s["description"],
            required=s["required"],
            detector=Detector(
                description=d["description"],
                after_step=d.get("after_step"),
                before_step=d.get("before_step"),
            ),
        ))

    if "scoring" not in raw:
        raise KeyError("Missing 'scoring' section in compliance spec")

    spec = ComplianceSpec(
        id=raw["id"],
        name=raw["name"],
        source_rule=raw["source_rule"],
        version=raw["version"],
        steps=tuple(steps),
        threshold_promote_to_hook=raw["scoring"]["threshold_promote_to_hook"],
    )

    return _validate_spec(spec)


def _validate_spec(spec: ComplianceSpec) -> ComplianceSpec:
    for field in ("id", "name", "source_rule"):
        _require_text(getattr(spec, field), field)
    if isinstance(spec.version, bool) or not isinstance(spec.version, (str, int, float)):
        raise ValueError("version must be a string or number")
    threshold = spec.threshold_promote_to_hook
    if (isinstance(threshold, bool) or not isinstance(threshold, (int, float))
            or not 0 <= threshold <= 1):
        raise ValueError("scoring.threshold_promote_to_hook must be between 0 and 1")
    for index, step in enumerate(spec.steps):
        _require_text(step.id, f"steps[{index}].id")
        _require_text(step.description, f"steps[{index}].description")
        _require_text(step.detector.description, f"steps[{index}].detector.description")
        if not isinstance(step.required, bool):
            raise ValueError(f"steps[{index}].required must be a boolean")
    ids = [step.id for step in spec.steps]
    if len(ids) != len(set(ids)):
        raise ValueError("step ids must be unique")
    for step in spec.steps:
        after = step.detector.after_step
        before = step.detector.before_step
        if after is not None and after == before:
            raise ValueError(f"step {step.id!r}: after_step and before_step cannot name the same step")
        for field in ("after_step", "before_step"):
            target = getattr(step.detector, field)
            if target is not None and (not isinstance(target, str) or target == step.id or target not in ids):
                raise ValueError(f"step {step.id!r}: {field} must name another declared step")
    return spec


def _require_text(value: object, field: str) -> None:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} must be a non-empty string")
