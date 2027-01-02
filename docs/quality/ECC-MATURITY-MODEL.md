# ECC Maturity Model

A level is claimed only when every requirement is demonstrated by `npm run qualify`.

| Level | Requirements |
|---|---|
| 0 Unqualified | — |
| 1 Verified catalog | catalog and documentation integrity gates PASS |
| 2 Intelligent selection | level 1 + routing gate PASS + a held-out routing set measured |
| 3 Verified execution | level 2 + benchmark missions executed and `execution_quality` PASS |
| 4 Governed orchestration | level 3 + measured coordination, permissions and independent verification on missions |
| 5 Adaptive excellence | level 4 + controlled learning, measured optimization, continuous non-regression |

Run `npm run qualify` to see the level the current tree demonstrates. A capability that is not installed makes its dimension `NOT_EVALUATED`; it lowers coverage and can block a level, but it never counts as passed.

The global score is computed over measured dimensions only and always published with its coverage; with roughly half the weight unmeasured, it is a progress indicator, not a measure of intelligence.

Verdicts: `QUALIFIED`, `QUALIFIED_WITH_LIMITATIONS` (only when no eliminatory gate failed), `NOT_QUALIFIED`, `BLOCKED`, `NOT_EVALUATED`.
