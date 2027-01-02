"""Offline tests for the data-scraper skill's publisher search example."""

import io
import json
import os
import runpy
import subprocess
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import UTC, datetime
from email.message import Message
from http.client import IncompleteRead
from pathlib import Path
from typing import Any
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.request import OpenerDirector

try:
    import pytest
except ModuleNotFoundError as error:
    # Direct unittest execution must not require pytest.
    if error.name != "pytest":
        raise
else:
    pytestmark = pytest.mark.unit

SKILL = Path(__file__).resolve().parents[1] / "skills" / "data-scraper-agent"
SCRIPT = SKILL / "scripts" / "publisher_search.py"
FIXTURE = SKILL / "examples" / "publisher-search.json"
ARGS = [
    "grid storage",
    "--domain",
    "example.org",
    "--domain",
    "example.com",
    "--from-date",
    "2026-03-01",
    "--to-date",
    "2026-03-31",
]


def run_cli(
    args: list[str],
    key: str = "test-only",
    response: bytes | Exception = b'{"results":[]}',
) -> tuple[int | str | None, str, str, Any]:
    stdout, stderr = io.StringIO(), io.StringIO()
    with (
        patch.object(sys, "argv", [str(SCRIPT), *args]),
        patch.dict(os.environ, {"CONTEXT_DEV_API_KEY": key}),
        patch.object(OpenerDirector, "open", autospec=True) as send,
        patch(
            "socket.getaddrinfo",
            side_effect=AssertionError("unexpected network lookup"),
        ),
        patch(
            "socket.socket.connect", side_effect=AssertionError("unexpected connection")
        ),
        redirect_stdout(stdout),
        redirect_stderr(stderr),
    ):
        if isinstance(response, Exception):
            send.side_effect = response
        else:
            send.return_value = io.BytesIO(response)
        try:
            runpy.run_path(str(SCRIPT), run_name="__main__")
        except SystemExit as error:
            code = error.code
        else:
            code = 0
    return code, stdout.getvalue(), stderr.getvalue(), send


class PublisherSearchTests(unittest.TestCase):
    def test_fixture_command_prints_only_ranked_in_scope_collection_records(
        self,
    ) -> None:
        env = {k: v for k, v in os.environ.items() if k != "CONTEXT_DEV_API_KEY"}
        start = datetime.now(UTC).date().isoformat()
        completed = subprocess.run(
            [sys.executable, str(SCRIPT), *ARGS, "--fixture", str(FIXTURE)],
            text=True,
            capture_output=True,
            env=env,
            timeout=5,
            check=False,
        )
        end = datetime.now(UTC).date().isoformat()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(completed.stderr, "")
        rows = json.loads(completed.stdout)
        self.assertEqual(
            [row["date_found"] in {start, end} for row in rows], [True, True]
        )
        self.assertEqual(
            [{k: v for k, v in row.items() if k != "date_found"} for row in rows],
            [
                {
                    "name": "Grid storage pilot announced",
                    "url": "https://news.example.org/grid-storage-pilot",
                    "source": "news.example.org",
                    "published_at": "2026-03-31T23:59:59Z",
                },
                {
                    "name": "Storage capacity report",
                    "url": "https://example.com/storage-capacity",
                    "source": "example.com",
                    "published_at": "2026-03-01T01:00:00+01:00",
                },
            ],
        )

    def test_live_command_posts_documented_filters_to_one_fixed_endpoint(self) -> None:
        code, stdout, stderr, send = run_cli(
            [
                *ARGS,
                "--domain",
                "EXAMPLE.ORG.",
                "--limit",
                "3",
                "--live",
            ]
        )
        self.assertEqual((code, json.loads(stdout), stderr), (0, [], ""))
        send.assert_called_once()
        opener, request = send.call_args.args
        self.assertEqual(request.method, "POST")
        self.assertEqual(request.full_url, "https://api.context.dev/v1/search")
        self.assertEqual(request.get_header("Authorization"), "Bearer test-only")
        self.assertEqual(request.get_header("Content-type"), "application/json")
        self.assertEqual(send.call_args.kwargs["timeout"], 15)
        self.assertEqual(
            json.loads(request.data),
            {
                "query": "grid storage",
                "limit": 3,
                "index": {
                    "id": "web",
                    "includeDomains": ["example.org", "example.com"],
                    "date": {"from": "2026-03-01", "to": "2026-03-31"},
                },
            },
        )
        for handler in opener.handlers:
            if hasattr(handler, "redirect_request"):
                self.assertIsNone(
                    handler.redirect_request(
                        request, None, 302, "", {}, "https://other.invalid/"
                    )
                )
                break
        else:
            self.fail("no redirect handler registered")

    def test_fixture_skips_transport_even_with_key_and_honors_limit(self) -> None:
        code, stdout, stderr, send = run_cli(
            [*ARGS, "--fixture", str(FIXTURE), "--limit", "1"]
        )
        send.assert_not_called()
        self.assertEqual((code, stderr), (0, ""))
        self.assertEqual(
            [row["name"] for row in json.loads(stdout)],
            ["Grid storage pilot announced"],
        )

    def test_invalid_args_and_missing_key_fail_before_transport(self) -> None:
        cases = [
            (ARGS, "required"),
            ([*ARGS, "--live", "--fixture", str(FIXTURE)], "not allowed"),
            ([*ARGS, "--live", "--limit", "0"], "1 to 100"),
            ([*ARGS, "--live", "--limit", "101"], "1 to 100"),
            ([*ARGS, "--live", "--domain", "https://example.org"], "publisher domain"),
            ([*ARGS, "--live", "--domain", "localhost.local"], "publisher domain"),
            ([*ARGS, "--live", "--to-date", "2026-04-31"], "YYYY-MM-DD"),
            ([*ARGS, "--live", "--from-date", "20260301"], "YYYY-MM-DD"),
            ([*ARGS, "--live", "--from-date", "2026-04-01"], "on or before"),
            (
                [
                    *ARGS,
                    "--live",
                    *[v for i in range(99) for v in ("--domain", f"d{i}.com")],
                ],
                "at most 100",
            ),
            ([" " * 3, *ARGS[1:], "--live"], "1 to 500"),
            (["x" * 501, *ARGS[1:], "--live"], "1 to 500"),
            ([*ARGS, "--live"], "CONTEXT_DEV_API_KEY"),
        ]
        for args, message in cases:
            with self.subTest(message=message):
                code, stdout, stderr, send = run_cli(args, key="")
                send.assert_not_called()
                self.assertNotEqual(code, 0)
                self.assertEqual(stdout, "")
                self.assertIn(message, stderr)

    def test_statuses_have_safe_diagnostics_and_are_not_retried(self) -> None:
        messages = {
            302: "redirect",
            400: "search filters",
            401: "API key",
            402: "account balance",
            403: "permission",
            408: "timed out",
            429: "12 seconds",
            503: "HTTP 503",
        }
        for status, message in messages.items():
            with self.subTest(status=status):
                headers = Message()
                headers["Retry-After"] = "12"
                error = HTTPError(
                    "", status, "untrusted upstream text", headers, io.BytesIO()
                )
                code, stdout, stderr, send = run_cli([*ARGS, "--live"], response=error)
                send.assert_called_once()
                self.assertEqual((code, stdout), (1, ""))
                self.assertIn(message, stderr)
                self.assertNotIn("untrusted upstream text", stderr)
                self.assertNotIn("test-only", stderr)

    def test_transport_and_invalid_envelopes_do_not_look_like_empty_searches(
        self,
    ) -> None:
        cases: list[tuple[bytes | Exception, str]] = [
            (URLError("untrusted network detail"), "could not reach"),
            (URLError(TimeoutError("untrusted network detail")), "timed out"),
            (TimeoutError("untrusted network detail"), "timed out"),
            (IncompleteRead(b"untrusted network detail"), "could not read"),
            (b"not JSON", "invalid JSON"),
            (b"\xff", "invalid JSON"),
            (b"[]", "results array"),
            (b'{"results":{}}', "results array"),
            (b" " * (2 * 1024 * 1024 + 1), "response too large"),
        ]
        for response, message in cases:
            with self.subTest(message=message):
                code, stdout, stderr, send = run_cli(
                    [*ARGS, "--live"], response=response
                )
                send.assert_called_once()
                self.assertEqual((code, stdout), (1, ""))
                self.assertIn(message, stderr)
                self.assertNotIn("untrusted network detail", stderr)

    def test_bad_rows_do_not_enter_the_collection(self) -> None:
        base = {
            "url": "https://example.org/article",
            "title": "Title",
            "published_at": "2026-03-10T00:00:00Z",
        }
        bad_rows = [
            None,
            {**base, "url": "file:///etc/hosts"},
            {**base, "url": "https://[bad-url/article"},
            {**base, "url": "https://evil.invalid\\@example.org/article"},
            {**base, "url": "https://example.org@evil.invalid/article"},
            {**base, "url": "https://someone@example.org/article"},
            {**base, "title": "   "},
            {**base, "published_at": "2026-03-10T00:00:00"},
            {**base, "published_at": "unknown"},
            {**base, "published_at": "2026-04-01T00:00:00Z"},
        ]
        code, stdout, stderr, send = run_cli(
            [*ARGS, "--live"],
            response=json.dumps({"results": [*bad_rows, base]}).encode(),
        )
        send.assert_called_once()
        self.assertEqual((code, stderr), (0, ""))
        self.assertEqual([row["url"] for row in json.loads(stdout)], [base["url"]])
        self.assertEqual(json.loads(stdout)[0]["name"], "Title")

    def test_unavailable_fixture_cannot_fallback_to_live(self) -> None:
        code, stdout, stderr, send = run_cli(
            [*ARGS, "--fixture", str(FIXTURE / "missing.json")],
        )
        send.assert_not_called()
        self.assertEqual((code, stdout), (1, ""))
        self.assertIn("could not read the fixture", stderr)


if __name__ == "__main__":
    unittest.main()
