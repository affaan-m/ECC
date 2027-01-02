# ECC Autonomy Policy

Autonomy is bounded by contracts, budgets, acceptance criteria and decision points — never by the absence of supervision.

## Levels

| Level | Allowed | Evidence required to move up |
|---|---|---|
| A1 Assisted | analysis and recommendations | — |
| A2 Supervised | execution of authorized tasks with checks | mission contracts validate; verify dossiers produced |
| A3 Coordinated | multi-step missions with a task DAG | dependency gating respected on recorded missions |
| A4 Managed autonomous | full missions inside a defined scope | benchmark missions VERIFIED at a documented rate (not yet measured) |
| A5 Governed adaptive | controlled improvement of methods from validated results | A4 evidence plus a regression-free release history |

The level is recorded as `autonomy_level` in each contract. No level removes security restrictions or mandatory human decisions.

## Mission lifecycle

`RECEIVE → UNDERSTAND → QUALIFY → PLAN → VALIDATE PRECONDITIONS → ALLOCATE → EXECUTE → VERIFY → CORRECT → INDEPENDENT REVIEW → DELIVER → CAPITALIZE → CLOSE`

| Step | Artifact |
|---|---|
| QUALIFY / PLAN | contract file; `mission validate`, `mission plan` |
| EXECUTE / CORRECT | task transitions (`mission transition … --write`), bounded retries |
| VERIFY / REVIEW | evidence entries; `review` block; `mission verify` |
| CAPITALIZE | failure records with confirmed causes only; skill changes go through normal contribution review |

Simple changes do not need the full lifecycle: use a contract only from `L3` upward.

## Escalation

Stop and ask when the contract's `stop_conditions` match, when a transition needs a `permission_level` at or above `approvals_required_from`, when retries are exhausted, or when scope changes. Proceed on reasonable, reversible and documented assumptions (record them in `assumptions`).

## Checkpoints

A checkpoint is the contract file itself: `version`, task states, attempts, evidence and failures. After resuming, re-run `mission validate` and `mission plan` before any new transition.
