---
name: citation-verification
description: Verify academic DOIs, BibTeX entries, and inline manuscript citations against live Crossref and OpenAlex registries to catch fabricated references, retracted papers, and author/year metadata drift before publication or merge.
metadata:
  origin: community
---

# Citation Verification

Deterministic verification workflow for scholarly references in Markdown, LaTeX, Quarto, and BibTeX files. Instead of trusting model memory for DOIs, authors, or publication years, resolve every identifier against public Crossref and OpenAlex APIs before accepting or merging a manuscript.

## When to Activate

- Drafting or reviewing technical papers, literature surveys, whitepapers, or research documentation containing DOIs or `.bib` files
- Auditing LLM-assisted prose or generated bibliographies for hallucinated DOIs and mismatched author/year metadata
- Adding citation-integrity checks to a documentation review or pre-merge CI workflow
- Checking whether cited studies carry Crossref retraction notices or OpenAlex retraction flags

## Core Concepts

### 1. Never Verify Citations From Model Memory

Language models frequently produce syntactically plausible DOIs (such as `10.1038/s41586-023-09999-z`) that return HTTP 404 or resolve to a completely different paper. Verification must query authoritative scholarly metadata registries:

- **Crossref REST API** (`https://api.crossref.org/works/{doi}`): Primary DOI registration agency metadata, title, author list, publication year, and retraction updates (`update-to`, `updated-by`, `relation.is-retracted-by`).
- **OpenAlex Works API** (`https://api.openalex.org/works/https://doi.org/{doi}`): Open scholarly graph fallback with explicit boolean `is_retracted`, normalized publication year, and authorship records.

### 2. Five-State Verdict Model

Classify every extracted citation into one deterministic verdict:

| Verdict | Meaning | Required Action |
| --- | --- | --- |
| `VERIFIED` | DOI resolves and neither registry reports a retraction | Keep citation |
| `METADATA_MISMATCH` | Separate BibTeX drift check finds that claimed year or first-author surname disagrees with registry | Inspect and correct BibTeX/prose fields |
| `RETRACTED` | Crossref retraction relation or OpenAlex `is_retracted: true` detected | Flag immediately; replace or explicitly note retraction |
| `NOT_FOUND` | Both Crossref and OpenAlex return HTTP 404 | Unverified here; check doi.org or another registration agency before judging it |
| `NETWORK_ERROR` | Transient timeout or HTTP 429/5xx | Retry with exponential backoff; never treat as verified |

The CLI below performs DOI resolution and retraction checks. It does not parse claimed BibTeX authors or years, so it never assigns `METADATA_MISMATCH`. Apply the separate drift helper to parsed BibTeX metadata before using that verdict.

### 3. Normalization Before Lookup

Before calling registry APIs:
- Strip leading prefixes (`https://doi.org/`, `http://dx.doi.org/`, `doi:`)
- Trim trailing punctuation introduced by prose or Markdown (`.`, `,`, `;`, `)`, `]`, `}`)
- Lowercase the DOI for deduplication and caching
- Skip fenced code blocks when scanning Markdown so example invalid DOIs in documentation do not create false positives

## Code Examples

### Zero-Dependency Python DOI and Retraction Verifier

```python
#!/usr/bin/env python3
"""Verify DOIs against Crossref and OpenAlex using Python stdlib only."""

import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

DOI_RE = re.compile(r"\b(10\.\d{4,9}/[-._;()/:<>:+A-Za-z0-9]+)")
TRAILING_PUNCT = ".,;:]}>\"'"


def strip_prose_punctuation(doi: str) -> str:
    """Remove surrounding prose punctuation while preserving balanced DOI parentheses."""
    doi = doi.rstrip(TRAILING_PUNCT)
    while doi.endswith(")") and doi.count(")") > doi.count("("):
        doi = doi[:-1].rstrip(TRAILING_PUNCT)
    return doi


def _container_details(line: str) -> tuple[str, int, int, bool]:
    """Return fence candidate text, indentation, blockquote depth, and list-marker presence."""
    match = re.match(r"^(?:[ \t]*>[ \t]?)+", line)
    prefix = match.group(0) if match else ""
    rest = line[len(prefix):]
    list_marker = re.match(r"^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+(.*)$", rest)
    if list_marker:
        rest = list_marker.group(1)
    indent = len(rest) - len(rest.lstrip(" "))
    return rest[indent:], indent, prefix.count(">"), bool(list_marker)


def strip_fenced_blocks(text: str) -> str:
    """Remove Markdown fenced code blocks, respecting fence and container boundaries."""
    kept: list[str] = []
    fence_char = ""
    fence_len = 0
    fence_quote_depth = 0
    fence_in_list = False
    tick_fence = chr(96) * 3
    tilde_fence = "~" * 3
    for line in text.splitlines():
        stripped, indent, quote_depth, in_list = _container_details(line)
        if fence_char and quote_depth < fence_quote_depth:
            fence_char = ""
            fence_len = 0
            fence_quote_depth = 0
            fence_in_list = False
        if fence_char and fence_in_list:
            run = len(stripped) - len(stripped.lstrip(fence_char))
            closing = stripped.startswith(fence_char * fence_len) and run >= fence_len and stripped[run:].strip() == ""
            if closing:
                fence_char = ""
                fence_len = 0
                fence_quote_depth = 0
                fence_in_list = False
                continue
            if stripped and indent == 0 and not in_list:
                fence_char = ""
                fence_len = 0
                fence_quote_depth = 0
                fence_in_list = False
            else:
                continue
        if not fence_char:
            if indent <= 3 and (stripped.startswith(tick_fence) or stripped.startswith(tilde_fence)):
                ch = stripped[0]
                run = len(stripped) - len(stripped.lstrip(ch))
                rest = stripped[run:]
                if ch == "~" or chr(96) not in rest:
                    fence_char = ch
                    fence_len = run
                    fence_quote_depth = quote_depth
                    fence_in_list = in_list
                    continue
            kept.append(line)
        elif quote_depth == fence_quote_depth and indent <= 3 and not in_list:
            if stripped.startswith(fence_char * fence_len):
                run = len(stripped) - len(stripped.lstrip(fence_char))
                if run >= fence_len and stripped[run:].strip() == "":
                    fence_char = ""
                    fence_len = 0
                    fence_quote_depth = 0
                    fence_in_list = False
    return "\n".join(kept)


def extract_dois(text: str) -> list[str]:
    """Extract unique normalized DOIs, ignoring fenced Markdown code blocks."""
    cleaned = strip_fenced_blocks(text)
    seen: set[str] = set()
    dois: list[str] = []
    for match in DOI_RE.finditer(cleaned):
        doi = strip_prose_punctuation(match.group(1))
        key = doi.lower()
        if key not in seen:
            seen.add(key)
            dois.append(doi)
    return dois


def fetch_json(url: str, timeout: int = 12):
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "citation-verification-skill/1.0 (mailto:research@example.org)",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, None
    except Exception:
        return 0, None


def is_crossref_retracted(msg: dict) -> bool:
    for item in msg.get("updated-by", []) or []:
        if "retract" in str(item.get("type", "")).lower():
            return True
    rel = msg.get("relation") or {}
    if rel.get("is-retracted-by"):
        return True
    return False


def verify_doi(doi: str) -> dict:
    encoded = urllib.parse.quote(doi, safe="")
    cr_code, cr_data = fetch_json(f"https://api.crossref.org/works/{encoded}")
    oa_code, oa_data = fetch_json(f"https://api.openalex.org/works/https://doi.org/{encoded}")

    cr_ok = cr_code == 200 and isinstance(cr_data, dict) and isinstance(cr_data.get("message"), dict) and bool(cr_data["message"])
    oa_ok = oa_code == 200 and isinstance(oa_data, dict) and bool(oa_data.get("id"))
    cr_err = cr_code != 404 and not cr_ok
    oa_err = oa_code != 404 and not oa_ok

    if cr_code == 404 and oa_code == 404:
        return {"doi": doi, "status": "NOT_FOUND"}

    retracted = False
    title = ""
    year = None
    first_author = ""
    first_author_source = ""

    if cr_ok and cr_data:
        msg = cr_data.get("message", {})
        retracted = retracted or is_crossref_retracted(msg)
        titles = msg.get("title") or []
        title = titles[0] if titles else ""
        for date_key in ("published-print", "published-online", "issued", "created"):
            parts = (msg.get(date_key) or {}).get("date-parts") or []
            if parts and parts[0]:
                year = parts[0][0]
                break
        authors = msg.get("author") or []
        if authors:
            first_author = (authors[0].get("family") or "").strip()
            if first_author:
                first_author_source = "crossref"

    if oa_ok and oa_data:
        retracted = retracted or bool(oa_data.get("is_retracted"))
        if not title:
            title = oa_data.get("title") or ""
        if year is None:
            year = oa_data.get("publication_year")
        if not first_author:
            authorships = oa_data.get("authorships") or []
            if authorships:
                name = ((authorships[0].get("author") or {}).get("display_name") or "").strip()
                if name:
                    first_author = name
                    first_author_source = "openalex"

    if retracted:
        status = "RETRACTED"
    elif cr_err or oa_err or (not cr_ok and not oa_ok):
        status = "NETWORK_ERROR"
    else:
        status = "VERIFIED"

    return {
        "doi": doi,
        "status": status,
        "year": year,
        "first_author": first_author,
        "first_author_source": first_author_source,
        "title": title,
    }


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: verify_dois.py <file.md|file.bib|file.tex>", file=sys.stderr)
        return 2
    with open(sys.argv[1], encoding="utf-8") as fh:
        dois = extract_dois(fh.read())
    results = [verify_doi(doi) for doi in dois]
    print(json.dumps(results, indent=2))
    has_failure = any(r["status"] in ("NOT_FOUND", "RETRACTED", "NETWORK_ERROR") for r in results)
    return 1 if has_failure else 0


if __name__ == "__main__":
    raise SystemExit(main())
```

### BibTeX Author and Year Drift Check

When auditing `.bib` files, compare both publication year and first-author family name against the verified registry record:

```python
def author_surname_matches(claimed_surname: str, reg_author: str, source: str) -> bool:
    if not claimed_surname.strip() or not reg_author.strip():
        return True
    claimed_tokens = re.findall(r"[^\W_]+(?:-[^\W_]+)*", claimed_surname.lower())
    reg_tokens = re.findall(r"[^\W_]+(?:-[^\W_]+)*", reg_author.lower())
    if not claimed_tokens or not reg_tokens:
        return False
    if source == "openalex":
        return len(reg_tokens) >= len(claimed_tokens) and reg_tokens[-len(claimed_tokens):] == claimed_tokens
    return claimed_tokens == reg_tokens


def check_bibtex_drift(bib_year, bib_first_author: str, record: dict) -> list[str]:
    issues: list[str] = []
    reg_year = record.get("year")
    if bib_year and reg_year and abs(bib_year - reg_year) > 1:
        issues.append(f"year drift: bib={bib_year}, registry={reg_year}")
    reg_author = (record.get("first_author") or "").strip()
    source = record.get("first_author_source") or "crossref"
    if bib_first_author.strip() and reg_author and not author_surname_matches(bib_first_author, reg_author, source):
        issues.append(f"first-author drift: bib={bib_first_author}, registry={reg_author}")
    return issues
```

Note the 1-year tolerance on `abs(bib_year - reg_year) > 1`: journals frequently assign an online-first publication date in December and a print issue year the following January.

## Workflow Checklist

1. Extract all DOIs and BibTeX entries from changed `.md`, `.tex`, `.qmd`, and `.bib` files.
2. Deduplicate normalized DOIs and cache responses locally for the duration of the session.
3. Query Crossref first and OpenAlex as fallback/retraction corroboration with a descriptive `User-Agent` header.
4. Report a structured table listing `DOI`, `Verdict`, `Registry Year`, `First Author`, and `Action Required`.
5. Block publication or PR merge on any `NOT_FOUND` or `RETRACTED` entry; require manual confirmation on `METADATA_MISMATCH`.
6. Never guess replacement DOIs when an entry is `NOT_FOUND`; search Crossref/OpenAlex by title or ask the author for the primary source.

## Anti-Patterns

- **Guessing DOIs from memory**: If a citation lacks a DOI, query Crossref (`https://api.crossref.org/works?query.bibliographic=...`) and confirm title, authors, and year match before inserting it.
- **Treating HTTP 200 on `doi.org` alone as valid**: A resolving DOI can still belong to a retracted article or an unrelated paper whose year and authors do not match the BibTeX entry.
- **Silent pass on network errors**: Treat timeouts and HTTP 429/5xx responses as `NETWORK_ERROR` (unverified), never as `VERIFIED`.
- **Scanning inside code fences**: Documentation examples intentionally include synthetic DOIs; strip fenced blocks or support an explicit inline ignore marker (`verify-citations: ignore`).
- **Omitting a polite `User-Agent`**: Crossref routes requests with a contact `mailto:` in `User-Agent` to its faster polite pool and reduces rate-limit failures.

## Best Practices

- Run citation verification before finalizing any literature review, benchmark paper, or technical report.
- Pin verification in CI or pre-commit hooks for repositories that maintain shared `.bib` files or Markdown research notes.
- Allow a 1-year online-vs-print delta when checking publication years, while flagging deltas of 2+ years or mismatched first authors as `METADATA_MISMATCH`.
- Always check both Crossref retraction metadata and OpenAlex `is_retracted` because some retraction notices appear in one registry before the other.
- Keep verification read-only and zero-key so contributors can run it in local shells and CI without managing API secrets.

## Related Skills

- `deep-research`
- `article-writing`
- `docs-governance`
- `research-ops`
