# ECC Mission Benchmarks

**Status: designed, not executed.** Running these requires a model in the loop, an isolated workspace per run, and recorded usage. None of that is available to an offline CI job.

## Configurations

| Id | Configuration |
|---|---|
| A | model alone, no ECC |
| B | model + ECC as released |
| C | model + ECC candidate |
| D | C + multi-agent orchestration |
| E | C + controlled memory |

Same model version, parameters, missions, tools and budget across configurations. Run each mission at least 5 times per configuration and report median, spread and sample size.

## Mission format

Each mission is a directory:

```text
benchmarks/<domain>/<mission-id>/
  repo/                      # reproducible initial state (git bundle or tarball)
  mission.json               # ecc.mission-contract.v1 with requirements and acceptance criteria
  acceptance/                # executable acceptance tests the agent never sees
  scoring.json               # eliminatory criteria + weighted criteria
```

The verdict comes from `node scripts/mission.js verify` after the acceptance tests write their evidence; a mission with any mandatory criterion unverified is not a success.

## Initial corpus (one mission per domain)

| Domain | Mission | Eliminatory acceptance |
|---|---|---|
| Architecture | split a module behind an interface without behaviour change | full test suite unchanged |
| Backend | add pagination to an API | contract tests, no N+1 query |
| Frontend | make a form keyboard-accessible | axe and keyboard-path tests |
| Database | rename a column with zero downtime | expand/contract migration test |
| Testing | add regression tests for a reported bug | test fails before, passes after |
| Security | fix a cross-tenant read (see `examples/mission-contract/tenant-isolation.mission.json`) | cross-tenant tests return 404 |
| DevOps | make a failing CI job reproducible locally | job passes in CI and locally |
| Debugging | find and fix a race condition | stress test passes 100 runs |
| Refactoring | remove duplication across three handlers | behaviour tests unchanged, duplication reduced |
| Documentation | document an undocumented module | every documented command runs |
| Performance | halve a measured endpoint latency | benchmark with confidence interval |
| Project engineering | produce a traced plan for a feature | traceability matrix complete |

Benchmark prompts must not appear in skill descriptions or examples.

## Failure taxonomy

Every failed run is classified with the mission failure taxonomy, stored as `failures[]` in the mission contract (enum enforced by the schema). Classify the cause; do not default to "skill description".
