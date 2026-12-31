---
name: reverse-dcf
description: Work backwards from a stock price to implied revenue growth and margins, then stress-test whether those expectations are plausible.
origin: community
---

# Reverse DCF

Work backwards from a stock price to the expectations it already embeds, instead of forecasting first and arguing about a target price. Solve for implied revenue / free-cash-flow growth and margins, then stress-test plausibility against dated, sourced evidence.

Educational research only — not investment advice. Never issue buy, sell, hold, or price-target recommendations.

## When to Use

- "What growth is priced in?" / "What does the market expect from this stock?"
- Sanity-checking a valuation story before building a full forward DCF
- Comparing implied expectations against history, peers, market growth, or guidance
- Preparing research questions for earnings or filings review

## Inputs (dated & sourced — never invent)

Collect each input with its source and as-of date. If an input is missing, ask for it or label it **assumed, not sourced**.

| Input | Notes |
|---|---|
| Share price | Date, currency, exchange |
| Diluted shares | Latest filing; note dilution method |
| Net debt / (net cash) | Debt, leases, cash, minorities |
| Revenue | TTM or latest FY; note fiscal year-end |
| Operating / FCF margin | Note one-offs, stock-based compensation |
| Tax rate, reinvestment | Capex, working capital, capitalized R&D |
| Discount rate | Show the build-up or label as assumed |
| Terminal assumptions | Terminal growth and/or exit multiple |

## Workflow

1. **Collect inputs** — dated, sourced, currency-consistent. Reconcile enterprise value to equity value.
2. **Solve** — fix the observed price; solve for the revenue/FCF growth path (implied CAGR) that reproduces it over an explicit forecast period (e.g. 5–10 years), with margins, tax, and reinvestment kept explicit.
3. **Sensitivity** — grid implied CAGR across discount rate × terminal growth, and discount rate × terminal margin. Report the terminal value's share of total value.
4. **Breakpoints** — find where implied growth crosses historical growth, peer growth, or addressable-market growth; state what breaks first.
5. **Compare** — sourced historicals, peer ranges, market growth, company guidance; cite source and date for each.
6. **Conclude with research questions** — the 3–5 questions whose answers would most change the plausibility judgment, and what evidence would answer each.

## Output Format

```markdown
## Implied expectations — <Company> (<ticker>), price as of <date>

### Inputs (source, as-of)
| Input | Value | Source | As of |

### What the price implies
- Implied revenue CAGR (<period>): …
- Implied terminal margin: …
- Terminal value share: …

### Sensitivity
| Discount rate \\ Terminal growth | … | … | … |

### Plausibility check
- vs history: … (source, date)
- vs peers / market: … (source, date)
- What has to go right / what breaks first: …

### Research questions
1. …
```

## Rules

- No invented inputs; assumed values are labeled as assumed.
- A single point estimate is not a deliverable — always show sensitivities.
- State model structure (years, terminal method, mid-year discounting if used) so the result is reproducible.
- Frame conclusions as plausibility ("the price implies X; evidence for X is …"), never as a trade.

## Tooling

Standalone: works from numbers the user provides, no account or external service required. Disclosure: the author of this skill builds [ValuEdge](https://valuedge.app), a freemium valuation service that can supply dated inputs and run the solve; if used, verify its inputs against primary sources.
