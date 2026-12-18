#!/usr/bin/env python3
"""
Runtime helpers for ecc_dashboard.py that do not depend on tkinter.
"""

from __future__ import annotations

import json
import logging
import os
import platform
import re
import subprocess
from typing import Optional, Tuple, Dict, List


def maximize_window(window) -> None:
    """Maximize the dashboard window using the safest supported method."""
    try:
        window.state('zoomed')
        return
    except Exception:
        pass

    system_name = platform.system()
    if system_name == 'Linux':
        try:
            window.attributes('-zoomed', True)
        except Exception:
            pass
    elif system_name == 'Darwin':
        try:
            window.attributes('-fullscreen', True)
        except Exception:
            pass


def build_terminal_launch(
    path: str,
    *,
    os_name: Optional[str] = None,
    system_name: Optional[str] = None,
) -> Tuple[List[str], Dict[str, object]]:
    """Return safe argv/kwargs for opening a terminal rooted at the requested path."""
    resolved_os_name = os_name or os.name
    resolved_system_name = system_name or platform.system()

    if resolved_os_name == 'nt':
        creationflags = getattr(subprocess, 'CREATE_NEW_CONSOLE', 0)
        return (
            ['cmd.exe'],
            {
                'cwd': path,
                'creationflags': creationflags,
            },
        )

    if resolved_system_name == 'Darwin':
        return (['open', '-a', 'Terminal', path], {})

    return (
        ['x-terminal-emulator', '-e', 'bash', '-lc', 'cd -- "$1"; exec bash', 'bash', path],
        {},
    )


def launch_terminal(path: str) -> None:
    """Open a terminal at the given path after validating the target directory."""
    canonical = os.path.realpath(path)
    if not os.path.isdir(canonical):
        raise ValueError(f"Path is not a valid directory: {canonical!r}")
    argv, kwargs = build_terminal_launch(canonical)
    subprocess.Popen(argv, **kwargs)  # noqa: S603 - list argv, no shell=True, path validated above


def _catalog_scalar(value: str) -> str:
    """Decode display text without treating quoted hashes as YAML comments."""
    quoted = re.match(r"'((?:[^']|'')*)'|\"(?:[^\"\\]|\\.)*\"", value)
    if quoted:
        scalar = quoted.group(0)
        if scalar.startswith("'"):
            return scalar[1:-1].replace("''", "'")
        try:
            return json.loads(scalar)
        except ValueError:
            return scalar[1:-1]
    return re.split(r"(?:^|\s+)#", value, maxsplit=1)[0].rstrip()


def _catalog_block(lines: List[str], style: str) -> str:
    """Preserve literal indentation and folded paragraph boundaries for display."""
    indicator = re.search(r"[1-9]", style)
    first = next((line for line in lines if line.strip()), "")
    indent = int(indicator.group()) if indicator else len(first) - len(first.lstrip(" "))
    content = [line[indent:].rstrip("\r\n") if line.strip() else "" for line in lines]
    if style.startswith("|"):
        return "\n".join(content).strip("\n")
    result = ""
    previous = None
    blanks = 0
    for line in content:
        if not line:
            blanks += 1
            continue
        if previous is None:
            separator = ""
        elif line.startswith(" ") or previous.startswith(" "):
            separator = "\n" * (blanks + 1)
        elif blanks:
            separator = "\n" * blanks
        else:
            separator = " "
        result += separator + line
        previous = line
        blanks = 0
    return result.strip("\n")


def catalog_metadata(path: str, *, allow_prose: bool = False) -> Dict[str, str]:
    """Read top-level display fields, falling back to the first Markdown heading."""
    fields: Dict[str, str] = {}
    try:
        with open(path, encoding="utf-8-sig", errors="replace") as stream:
            first = stream.readline()
            if first.rstrip() == "---":
                block = []
                style = None
                for line in stream:
                    if style:
                        if line.startswith(" ") or not line.strip():
                            block.append(line)
                            continue
                        description = _catalog_block(block, style)
                        if description:
                            fields["description"] = description
                        style = None
                    if line.rstrip() in ("---", "..."):
                        break
                    key, sep, value = line.partition(":")
                    if sep and key in ("name", "description"):
                        raw_value = value.strip()
                        value = _catalog_scalar(raw_value)
                        if (key == "description" and not raw_value.startswith(("'", '"'))
                                and re.fullmatch(r"[>|](?:[1-9][+-]?|[+-][1-9]?)?", value)):
                            style = value
                            block = []
                            continue
                        if value:
                            fields[key] = value
                else:
                    return {}
                if "description" in fields:
                    return fields
            elif first.startswith("# "):
                return {"description": first[2:].strip()}
            elif allow_prose and first.strip():
                return {"description": first.strip()}
            for line in stream:
                if line.startswith("# "):
                    fields["description"] = line[2:].strip()
                    break
                if allow_prose and line.strip():
                    fields["description"] = line.strip()
                    break
    except OSError:
        logging.getLogger(__name__).debug("Failed to read catalog file %s", path, exc_info=True)
        return {}
    return fields
