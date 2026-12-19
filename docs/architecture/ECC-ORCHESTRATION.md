# ECC Orchestration

## Existing

- 72 agents with name, description, tools and model in frontmatter; reviewers declare read-only tool sets.
- Orchestration skills (`orch-*`, `team-agent-orchestration`, `dmux-workflows`) and worktree/tmux coordination scripts.
- A work-item queue (`scripts/work-items.js`) with free-form statuses (`open`, `in-progress`, `blocked`, `done`) — no dependency graph, no enforced transitions, no evidence.

## Implemented

### Agent capability registry

`scripts/lib/agent-registry.js` derives a registry from agent frontmatter — no second source of truth. Each agent gets a role class from its name and a permission tier from its declared tools (P0 read, P2 write, P3 execute; unknown tools count as P3). Measured on the shipped agents:

| Indicator | Value |
|---|---|
| Agents | 72 |
| Permission tiers | P0: 14, P2: 2, P3: 56 |
| Verifiers (reviewer/auditor/evaluator) | 29, of which 28 hold no Write/Edit |
| Descriptions that say when to use the agent | 51 / 72 |

`gan-evaluator` is the one verifier that writes; it writes its own scored feedback file, which the GAN harness requires. Bash grants can still mutate files: independence is declared, and enforced only by host permissions.

### Mission contracts

`schemas/mission-contract.schema.json` + `scripts/lib/mission-contract.js` + `scripts/mission.js`:

- graph checks: unknown, self and circular dependencies (cycle path reported), duplicate work, unplanned or unverifiable requirements, permission ceiling;
- plan: parallel batches, estimate-weighted critical path, ready and blocked tasks;
- states `PLANNED READY RUNNING BLOCKED FAILED RETRY_PENDING COMPLETED VERIFIED REJECTED CANCELLED` with an explicit transition table; a task can only become `READY`/`RUNNING` when every prerequisite is `VERIFIED`; retries are bounded by `budget.max_retries` (default 2), so recovery cannot loop.

```bash
node scripts/mission.js plan examples/mission-contract/tenant-isolation.mission.json
```

## Proposed, not built

- **Message protocol** (`TASK_ASSIGNED` … `TASK_VERIFIED`): map onto work-item events once two agents actually exchange tasks through the queue.
- **Allocation from measured performance**: needs per-agent outcome history, which does not exist yet.
- **Single-agent vs multi-agent comparison**: requires executed missions (see [ECC-MISSION-BENCHMARKS.md](../evaluation/ECC-MISSION-BENCHMARKS.md)).
