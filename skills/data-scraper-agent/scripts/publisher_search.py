"""Discover dated publisher pages and emit Data Scraper Agent records."""

import argparse
import json
import os
import re
import sys
from datetime import UTC, date, datetime
from http.client import HTTPException, HTTPMessage
from pathlib import Path
from typing import IO, cast
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

SEARCH_URL = "https://api.context.dev/v1/search"
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
DOMAIN = re.compile(
    r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?"
)
HTTP_HINTS = {
    400: "check the query and search filters",
    401: "check the API key",
    402: "check the account balance",
    403: "check key permissions and plan access",
    408: "search timed out; try a narrower query",
    429: "wait before retrying",
}


class SearchError(Exception):
    """A safe diagnostic for the CLI."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(
        self,
        req: Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: HTTPMessage,
        newurl: str,
    ) -> None:
        # A redirect must not forward the API key or query to another URL.
        return None


def parse_date(value: str) -> date:
    try:
        day = date.fromisoformat(value)
        if day.isoformat() == value:
            return day
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("expected a YYYY-MM-DD date")


def parse_domain(value: str) -> str:
    domain = value.strip().lower().removesuffix(".")
    if (
        len(domain) > 253
        or not DOMAIN.fullmatch(domain)
        or domain.endswith((".local", ".localhost", ".internal"))
    ):
        raise argparse.ArgumentTypeError(
            "expected a public publisher domain, not a URL"
        )
    return domain


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("query", help="Public search terms")
    parser.add_argument(
        "--domain",
        action="append",
        type=parse_domain,
        required=True,
        help="Publisher domain; repeat to include more publishers",
    )
    parser.add_argument("--from-date", type=parse_date, required=True)
    parser.add_argument("--to-date", type=parse_date, required=True)
    parser.add_argument(
        "--limit", type=int, default=10, help="Maximum search results (1 to 100)"
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--live", action="store_true", help="Send one search request")
    mode.add_argument(
        "--fixture", type=Path, help="Read a response file with no network"
    )
    args = parser.parse_args()
    if not 1 <= len(args.query.strip()) <= 500:
        parser.error("query must contain 1 to 500 characters")
    if len(set(args.domain)) > 100:
        parser.error("use at most 100 publisher domains")
    if args.from_date > args.to_date:
        parser.error("--from-date must be on or before --to-date")
    if not 1 <= args.limit <= 100:
        parser.error("--limit must be 1 to 100")
    return args


def http_error(error: HTTPError) -> SearchError:
    hint = HTTP_HINTS.get(error.code)
    if 300 <= error.code < 400:
        hint = "unexpected redirect"
    if error.code == 429 and error.headers:
        wait = error.headers.get("Retry-After", "").strip()
        if re.fullmatch(r"[0-9]{1,9}", wait):
            hint = f"wait {int(wait)} seconds before retrying"
    return SearchError(
        f"search failed (HTTP {error.code})" + (f": {hint}" if hint else "")
    )


def request_search(args: argparse.Namespace, domains: list[str]) -> bytes:
    key = os.environ.get("CONTEXT_DEV_API_KEY", "").strip()
    if not key:
        raise SearchError("set CONTEXT_DEV_API_KEY to run a live search")
    body = {
        "query": args.query.strip(),
        "limit": args.limit,
        "index": {
            "id": "web",
            "includeDomains": domains,
            "date": {
                "from": args.from_date.isoformat(),
                "to": args.to_date.isoformat(),
            },
        },
    }
    request = Request(
        SEARCH_URL,
        data=json.dumps(body).encode("utf-8"),
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with build_opener(NoRedirect()).open(request, timeout=15) as response:
            return cast(bytes, response.read(MAX_RESPONSE_BYTES + 1))
    except HTTPError as error:
        error.close()
        raise http_error(error) from None
    except (TimeoutError, URLError) as error:
        if isinstance(getattr(error, "reason", error), TimeoutError):
            raise SearchError("search timed out") from None
        raise SearchError("could not reach the search service") from None
    except (OSError, HTTPException, ValueError):
        raise SearchError("could not read the search response") from None


def load_results(body: bytes) -> list[object]:
    if len(body) > MAX_RESPONSE_BYTES:
        raise SearchError("search response too large")
    try:
        response = json.loads(body)
    except (ValueError, RecursionError):
        raise SearchError("search response contains invalid JSON") from None
    if not isinstance(response, dict) or not isinstance(response.get("results"), list):
        raise SearchError("search response is missing a results array")
    return cast(list[object], response["results"])


def publisher_host(url: object, domains: list[str]) -> str | None:
    if not isinstance(url, str) or re.search(r"[\s\\\x00-\x1f\x7f]", url):
        return None
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    host = parts.hostname
    if (
        parts.scheme not in {"https", "http"}
        or not host
        or parts.netloc.lower() != host
    ):
        return None
    if DOMAIN.fullmatch(host) and any(
        host == d or host.endswith("." + d) for d in domains
    ):
        return host
    return None


def matching_record(
    item: object, args: argparse.Namespace, domains: list[str], found: str
) -> dict[str, str] | None:
    if not isinstance(item, dict):
        return None
    title, url, published = item.get("title"), item.get("url"), item.get("published_at")
    host = publisher_host(url, domains)
    if (
        not host
        or not isinstance(title, str)
        or not title.strip()
        or not isinstance(published, str)
    ):
        return None
    try:
        when = datetime.fromisoformat(published)
        if when.tzinfo is None:
            return None
        day = when.astimezone(UTC).date()
    except (ValueError, OverflowError):
        return None
    if args.from_date <= day <= args.to_date:
        return {
            "name": title.strip(),
            "url": cast(str, url),
            "source": host,
            "date_found": found,
            "published_at": published,
        }
    return None


def main() -> int:
    args = parse_args()
    domains = list(dict.fromkeys(args.domain))
    try:
        if args.live:
            body = request_search(args, domains)
        else:
            with args.fixture.open("rb") as response:
                body = response.read(MAX_RESPONSE_BYTES + 1)
        results = load_results(body)
    except (OSError, SearchError) as error:
        message = (
            str(error)
            if isinstance(error, SearchError)
            else "could not read the fixture"
        )
        print(message, file=sys.stderr)
        return 1

    found = datetime.now(UTC).date().isoformat()
    records: dict[str, dict[str, str]] = {}
    for item in results:
        record = matching_record(item, args, domains, found)
        if record and record["url"] not in records:
            records = {**records, record["url"]: record}
        if len(records) == args.limit:
            break
    print(json.dumps(list(records.values()), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
