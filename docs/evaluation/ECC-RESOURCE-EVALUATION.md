# ECC Resource Evaluation

## Existing instrumentation

| Source | Measures |
|---|---|
| `scripts/hooks/cost-tracker.js` | per-session tool and cost signals where the host exposes them |
| `scripts/lib/session-cost-snapshot.js` | normalized session cost snapshots |
| skills `token-budget-advisor`, `context-budget`, `cost-tracking` | guidance, not measurement |

What the host does not expose (cached tokens on some harnesses, human review time) is reported as unavailable, never estimated silently.

## Implemented: budget contract

`budget` in a mission contract holds seven limits. `null` means *not configured* — the execution-policy default applies, and with no default the limit is reported as `unconfigured`, never as permission to consume without bound.

```bash
node scripts/mission.js budget examples/mission-contract/tenant-isolation.mission.json --usage usage.json --defaults defaults.json
```

`usage.json` keys: `input_tokens`, `output_tokens`, `model_calls`, `tool_calls`, `execution_time_seconds`, `estimated_cost`, `retries`. Exit code 1 when a limit is exceeded.

## Complexity levels

`complexity_level` (`L0`–`L5`) is part of the contract. At `L4`/`L5`, a task reviewed by its own implementer is an error, not a warning.

## Not measured

Cost per successful mission, tokens per successful mission and any token-reduction target need executed benchmark missions. Reduction targets remain hypotheses until measured.
