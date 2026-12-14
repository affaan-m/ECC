# ECC Evaluation Methodology

## Principles

- Report only measured values; anything else is `NOT_EVALUATED` with the way to measure it.
- Separate tuning data from held-out data. A gain that appears only on data used to design the change is not a gain.
- Compare paired: same prompts, same registry, same Node version, one variable changed.
- Eliminatory criteria are never offset by a weighted score.
- A reduction in context or cost is not an improvement unless quality is unchanged or better.

## Routing evaluation

| Set | File | Role |
|---|---|---|
| direct (52) | `tests/fixtures/context-selection/routing-prompts.json` | gated: top-1 ≥ 0.80, top-3 ≥ 0.88, 0 wrong loads |
| paraphrased (25) | same file | reported; community-written |
| holdout (24), when installed | `tests/fixtures/context-selection/routing-prompts-holdout.json` | reported; never used to tune routing vocabulary; any wrong load fails the run |

Metrics: top-1 rate, top-3 rate, admission precision and wrong loads, per set. To compare two routing configurations, keep the prompts and registry fixed and change one variable; `--baseline` prints the change in top-1, top-3 and admission precision for each set. These are set totals: they do not show which individual prompts improved or regressed. Only wrong automatic loads are listed one by one (`wrongLoads` in the `--json` output).

```bash
npm run routing:check -- --json > before.json   # then, on the candidate:
npm run routing:check -- --baseline before.json
```

A gain that appears only on data used to design the change is not a gain: keep tuning and held-out data separate.

## Mission evaluation

When mission contracts are installed, missions are expressed as `ecc.mission-contract.v1` files and `node scripts/mission.js verify` produces the evidence dossier:

- a criterion is **PASS** only with probative evidence (`automated-test`, `command-output`, `static-analysis`, `independent-review`, `manual-check`, `artifact`) and no FAIL evidence; `self-report` never verifies;
- a requirement is satisfied only when all its criteria pass — a task marked done is not enough;
- the mission is **VERIFIED** only when every mandatory criterion passes, every task is verified or cancelled, and an independent reviewer (not an implementer) approved it.

## Qualification

`npm run qualify` aggregates every measurement into `ecc.qualification-report.v1`, validated against `schemas/qualification-report.schema.json`. See [ECC-MATURITY-MODEL.md](../quality/ECC-MATURITY-MODEL.md).
