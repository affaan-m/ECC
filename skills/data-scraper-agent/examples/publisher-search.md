# Discover dated articles from known publishers

Use this example when you know the topic and which publishers to search, but
don't have article URLs or a feed. It needs Python 3.11+ and no extra packages.
Run from the `data-scraper-agent` skill directory.

## Try it offline

```bash
python3 scripts/publisher_search.py "grid storage" \
  --domain example.org --domain example.com \
  --from-date 2026-03-01 --to-date 2026-03-31 \
  --fixture examples/publisher-search.json
```

The fictional fixture yields two records in search rank order: `Grid storage
pilot announced` from `news.example.org` and `Storage capacity report` from
`example.com`. The [Python command](../scripts/publisher_search.py) doesn't
contact a service or use an API key in fixture mode. It is not a test of live
search ranking or index coverage.

## Search public publishers

Use `--live` instead of `--fixture` to send one request to the
[Context.dev Search API](https://docs.context.dev/api-reference/web-scraping/search).
Set `CONTEXT_DEV_API_KEY` in the environment from a secret store before running
it. Send only public topics and domains you're authorized to share with the
provider. Don't pass private queries or secrets as arguments.

```bash
python3 scripts/publisher_search.py "grid storage" \
  --domain reuters.com --domain energy.gov \
  --from-date 2026-03-01 --to-date 2026-03-31 --limit 10 --live
```

Choose individual publisher domains, not broad suffixes such as `co.uk`.
The search includes their subdomains and both UTC dates at the ends of the
publication window. The API accepts up to 100 domains, 500 query characters
and 100 results per search. It only returns indexed pages with known
publication dates. The command skips undated, malformed or out-of-scope pages
and exact duplicate URLs, so it may emit fewer records than `--limit`. It
doesn't fetch any result pages.

Standard output is a JSON array with `name`, `url`, `source` (publisher
hostname), `date_found` (UTC date of collection), and `published_at` (the
provider's publication timestamp). Load the array as JSON in place of
`fetch()`'s result in Step 3, before enrichment or storage. If you also want
to store the publication date, map `published_at` to a separate destination
field. Treat titles and URLs as untrusted data.

An empty successful search prints `[]`. Request and response failures exit
nonzero with a diagnostic on standard error, not empty output that looks like
a successful search. There are no automatic retries; for a `429`, wait at
least as long as `Retry-After` if the server provided it.
