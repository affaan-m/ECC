# Cross-node steering

The hub admits a cooperative write only for a published session in a live, freshly registered incarnation. Its complete pair-epoch vector must match the hub and it must hold course or be clear to write for every pair. Admission applies to that request at the hub. Clients that edit git worktrees directly bypass this API.

A lost heartbeat followed by a delayed write is a counterexample if the hub trusts transport reachability alone. Liveness and publication eligibility are separate. Restarting the hub invalidates all sessions and reserves a new durable incarnation before serving requests.

The scripted benchmark uses two nodes and a single trusted repository namespace. Scenarios include converging ranges, dependency-only risk, disjoint paths, a timeout during resolution, delayed and duplicate messages, and hub restart.

## Running the opt-in service

Use Node 22.13 or newer for the hub's built-in SQLite driver. Both processes require `ECC_CROSS_NODE_STEER=1`. Example commands from the repo root:

```sh
ECC_CROSS_NODE_STEER=1 node scripts/cross-node-steer/run.js hub /persistent/tcas 127.0.0.1 8788 15000 graph.json
ECC_CROSS_NODE_STEER=1 node scripts/cross-node-steer/run.js node http://127.0.0.1:8788 mini-a sessions.json 3000
```

The optional hub graph file is a trusted snapshot of the repository's dependency graph, in the existing `{ "adjacency": { "client/use.js": ["lib/service.js"] } }` format. Omission enables only file and tree comparisons. The node's local JSON file contains a current array of control-pane sessions with `id`, `createdAt` and `worktree.path` (and optionally `worktree.base`). Each iteration reads local git diffs using the existing session adapter. Use one hub per shared repo. Set the heartbeat interval below the lease timeout, allowing time for the git and delivery work.

Use a stable state directory on local disk. A new hub sharing this directory supersedes its predecessor. Deleting, rolling back or cloning the database breaks epoch uniqueness. Node IDs identify trusted peers. Every peer able to reach this HTTP endpoint can claim an ID. Bind on a private interface with access restricted to trusted machines. For HTTPS use a trusted TLS terminator. The node only invokes the local message sink and retries failed deliveries on subsequent snapshots. Polling delivers the latest pair state and can coalesce transitions between polls.

For write admission POST JSON to `/write` with `node_id`, `node_epoch`, `session` and `epochs` mapping every pair in that session's heartbeat snapshot (including CLEAR) to its `advisory_epoch`. A write needs an affirmative response for every attempt. A response represents an instantaneous admission decision, never a reusable lock. Hub restart or lease loss requires fresh registration and publication. A superseded agent exits on its next heartbeat. Local delivery goes through `ecc-tui messages send`.
