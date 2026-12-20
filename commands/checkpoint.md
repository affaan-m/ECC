---
description: Create, verify, or list workflow checkpoints after running verification checks.
---

# Checkpoint Command

Create or verify a checkpoint in your workflow.

## Usage

`/checkpoint [create|verify|list] [name]`

## Create Checkpoint

When creating a checkpoint:

1. Run `/verify quick` to ensure current state is clean
2. Create a git stash or commit with checkpoint name
3. Log checkpoint to `.claude/checkpoints.log`:

```bash
echo "$(date +%Y-%m-%d-%H:%M) | $CHECKPOINT_NAME | $(git rev-parse --short HEAD)" >> .claude/checkpoints.log
```

4. Report checkpoint created

## Verify Checkpoint

When verifying against a checkpoint:

1. Read checkpoint from log
2. Compare current state to checkpoint:
   - Files added since checkpoint
   - Files modified since checkpoint
   - Test pass rate now vs then
   - Coverage now vs then

3. Report:
```
CHECKPOINT COMPARISON: $NAME
============================
Files changed: X
Tests: +Y passed / -Z failed
Coverage: +X% / -Y%
Build: [PASS/FAIL]
```

### Repeated test checks

When the developer requests cached checks between edits, follow the
`verification-loop` skill's repeated local checks first. Prefer project-native
caching. For its Throng path, review the exact `test` profile, local resources
and first download with the developer. Skip this path if a remote cache is
enabled or uncertain in the environment, project or user configuration.
A remote cache can upload test output.

From the trusted project root, with `ECC_ROOT` set to the absolute path of
the trusted ECC installation, run this only after that review and approval:

```sh
node "${ECC_ROOT:?Set ECC_ROOT to the installed ECC root}/scripts/lib/checkpoint-tests.js" --reviewed-local-test
```

Record the JSON `cached` and `executed` unit counts separately. The test totals
include both. A cached failure blocks until a fresh run of the affected suite
passes. If the helper is unavailable, reports `blocked`, or the suite has
changed, use the project's normal tests. Never infer coverage, fresh execution
or a change in pass rate from cached results. Keep the final tests and coverage
gate.

## List Checkpoints

Show all checkpoints with:
- Name
- Timestamp
- Git SHA
- Status (current, behind, ahead)

## Workflow

Typical checkpoint flow:

```
[Start] --> /checkpoint create "feature-start"
   |
[Implement] --> /checkpoint create "core-done"
   |
[Test] --> /checkpoint verify "core-done"
   |
[Refactor] --> /checkpoint create "refactor-done"
   |
[PR] --> /checkpoint verify "feature-start"
```

## Arguments

$ARGUMENTS:
- `create <name>` - Create named checkpoint
- `verify <name>` - Verify against named checkpoint
- `list` - Show all checkpoints
- `clear` - Remove old checkpoints (keeps last 5)
