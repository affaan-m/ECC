"""Shared utilities for skill-comply scripts."""

from __future__ import annotations

# Seconds allowed for one `claude -p` call that generates a spec or scenarios,
# or classifies a trace. A nested `claude -p` loads the user's hooks, skills and
# MCP servers, so a generation call can exceed the old 60-120 s limits.
DEFAULT_GEN_TIMEOUT = 600


def extract_yaml(text: str) -> str:
    """Extract YAML from LLM output, stripping markdown fences if present."""
    lines = text.strip().splitlines()
    if lines and lines[0].startswith("```"):
        lines = lines[1:]
    if lines and lines[-1].startswith("```"):
        lines = lines[:-1]
    return "\n".join(lines)
